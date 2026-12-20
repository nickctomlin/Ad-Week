// MCP (Model Context Protocol) endpoint so a local AI agent can ask questions about this week's deals.
// Transport: Streamable HTTP, stateless, plain JSON responses (no SSE stream needed — every tool answers
// at once). Connect an MCP client to  http://<server>:<port>/mcp  (or the Tailscale https:// address).
// All tools are read-only. Set ADWEEK_MCP_TOKEN in .env to require that key ("Authorization: Bearer <key>"
// or "X-API-Key: <key>").
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { db } from './db.ts';
import { config } from './config.ts';
import { geocodeZip, UserError } from './geo.ts';
import { findStores } from './stores.ts';
import { chainStatuses, dealsForDisplay } from './api.ts';
import { getJob, isStale, startIngest, trackZip } from './ingest.ts';
import { CHAINS } from './sources/types.ts';
import { DEPARTMENTS } from './departments.ts';
import { diningSnapshot, startDiningRefresh } from './dining/service.ts';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const RADII = [5, 10, 15, 25];
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

type Args = Record<string, unknown>;
type Tool = { name: string; description: string; inputSchema: object; run: (a: Args) => Promise<unknown> | unknown };

// ---------- argument helpers ----------
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (v == null || v === '' ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined);
const words = (q: string | undefined) => (q ? q.toLowerCase().split(/[^a-z0-9$%.]+/).filter(Boolean) : []);
const matches = (text: string, ws: string[]) => {
  const t = text.toLowerCase();
  return ws.every((w) => t.includes(w) || (w.endsWith('s') && t.includes(w.slice(0, -1))));
};

/** The ZIP the app was last used with, so the agent doesn't need to know it. */
function defaultZip(): string {
  const row = db.prepare('SELECT zip FROM tracked_zips ORDER BY last_requested DESC LIMIT 1').get() as { zip: string } | undefined;
  if (!row) throw new UserError('No ZIP code given, and the Ad Week app has not been used with one yet. Pass a 5-digit "zip".');
  return row.zip;
}

async function area(a: Args) {
  const zip = str(a.zip) ?? defaultZip();
  const radius = num(a.radius) ?? 10;
  if (!RADII.includes(radius)) throw new UserError(`radius must be one of ${RADII.join(', ')} miles.`);
  const place = await geocodeZip(zip);
  const lookup = await findStores(place, radius);
  return { zip, radius, place, lookup };
}

const zipProps = {
  zip: { type: 'string', description: '5-digit ZIP code. Defaults to the ZIP last used in the Ad Week app.' },
  radius: { type: 'number', enum: RADII, description: 'Store search radius in miles (default 10).' },
};

// ---------- tools ----------
const TOOLS: Tool[] = [
  {
    name: 'search_deals',
    description: "Search this week's grocery sale prices from local weekly ads (Kroger, Tom Thumb, Market Street, ALDI, H-E-B, Sprouts) near the user. "
      + 'Returns item, store, sale price, regular price, % off, unit price, and how the price compares with past weeks. '
      + 'Call with no query to browse; combine filters to answer questions like "cheapest chicken" or "biggest discounts on produce".',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words that must all appear in the item, e.g. "chicken thighs", "eggs", "coffee".' },
        chain: { type: 'string', enum: CHAINS.map((c) => c.id), description: 'Only this store chain.' },
        department: { type: 'string', enum: DEPARTMENTS.map((d) => d.id), description: 'Only this store department.' },
        max_price: { type: 'number', description: 'Only deals priced at or below this many dollars.' },
        min_percent_off: { type: 'number', description: 'Only deals at least this % below the regular price.' },
        sort: { type: 'string', enum: ['percent_off', 'price', 'unit_price', 'item'], description: 'Sort order (default percent_off, biggest first).' },
        limit: { type: 'number', description: 'Max results, 1–100 (default 25).' },
        ...zipProps,
      },
    },
    async run(a) {
      const { zip, radius, lookup } = await area(a);
      trackZip(zip);
      if (isStale(zip) && !getJob(zip)?.running) startIngest(zip);
      const ws = words(str(a.query));
      const chain = str(a.chain), dept = str(a.department);
      const maxPrice = num(a.max_price), minOff = num(a.min_percent_off);
      let deals = dealsForDisplay(zip, lookup.stores).filter((d) =>
        (!ws.length || matches(`${d.item} ${d.canonicals.join(' ')} ${d.deptLabel} ${d.promoText ?? ''}`, ws))
        && (!chain || d.chain === chain) && (!dept || d.dept === dept)
        && (maxPrice == null || (d.salePrice != null && d.salePrice <= maxPrice))
        && (minOff == null || (d.percentOff ?? 0) >= minOff));
      const total = deals.length;
      const sort = str(a.sort) ?? 'percent_off';
      const inf = (v: number | null | undefined) => v ?? Infinity;
      if (sort === 'percent_off') deals.sort((x, y) => (y.percentOff ?? -1) - (x.percentOff ?? -1));
      else if (sort === 'price') deals.sort((x, y) => inf(x.salePrice) - inf(y.salePrice));
      else if (sort === 'unit_price') deals.sort((x, y) => inf(x.unitPrice) - inf(y.unitPrice));
      const limit = Math.min(100, Math.max(1, Math.round(num(a.limit) ?? 25)));
      deals = deals.slice(0, limit);
      return {
        zip, radiusMiles: radius, matched: total, showing: deals.length,
        loading: getJob(zip)?.running ? "This week's ads are still loading; ask again in a minute for complete results." : undefined,
        deals: deals.map((d) => ({
          item: d.item, store: d.chainName,
          location: d.store ? `${d.store.name}, ${d.store.address} (${d.store.distance} mi)` : null,
          otherNearbyStores: d.otherStores || undefined,
          price: d.salePrice != null ? `$${d.salePrice.toFixed(2)}${d.priceUnit ? `/${d.priceUnit}` : ''}` : null,
          promo: d.promoText || undefined,
          regularPrice: d.regularPrice ?? undefined, percentOff: d.percentOff ?? undefined,
          unitPrice: d.unitPrice != null ? `$${d.unitPrice}/${d.unitPriceUnit}` : undefined,
          department: d.deptLabel, limit: d.limit ?? undefined, validThrough: d.validTo?.slice(0, 10) ?? undefined,
          priceHistory: d.history?.priorWeeks ? { usual: d.history.usual, lowest: d.history.low, weeksSeen: d.history.priorWeeks } : undefined,
        })),
      };
    },
  },
  {
    name: 'deals_overview',
    description: "Summary of this week's ads near the user: which stores are nearby, how many deals each chain and department has, and when each ad was last updated / runs through. Good first call.",
    inputSchema: { type: 'object', properties: { ...zipProps } },
    async run(a) {
      const { zip, radius, place, lookup } = await area(a);
      const deals = dealsForDisplay(zip, lookup.stores);
      const count = (key: (d: (typeof deals)[number]) => string) => deals.reduce<Record<string, number>>((m, d) => ((m[key(d)] = (m[key(d)] ?? 0) + 1), m), {});
      return {
        zip, place: `${place.city}, ${place.state}`, radiusMiles: radius, totalDeals: deals.length,
        dealsByStore: count((d) => d.chainName), dealsByDepartment: count((d) => d.deptLabel),
        ads: chainStatuses(zip, lookup.stores, lookup.errors).filter((c) => c.status !== 'no-stores').map((c) => ({
          store: c.name, status: c.status, storesNearby: c.storesInRadius, validThrough: c.validThrough?.slice(0, 10) ?? null,
          updated: c.updatedAt ? new Date(c.updatedAt).toISOString() : null, notes: c.messages.length ? c.messages : undefined,
        })),
        nearestStores: lookup.stores.slice(0, 12).map((s) => `${s.name} — ${s.address} (${s.distance} mi)`),
      };
    },
  },
  {
    name: 'get_shopping_list',
    description: "The user's saved Ad Week shopping list (items they added from deals, with quantity, price and store).",
    inputSchema: { type: 'object', properties: {} },
    run: () => saved('default'),
  },
  {
    name: 'get_watches',
    description: 'Items the user is watching for a good sale price in Ad Week.',
    inputSchema: { type: 'object', properties: {} },
    run: () => saved('watches'),
  },
  {
    name: 'restaurant_offers',
    description: 'Current public restaurant deals and coupons (Wendy’s, McDonald’s, Taco Bell, SONIC, Arby’s, Chili’s, Applebee’s…) gathered by Ad Week.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Words to match in the restaurant or offer, e.g. "taco bell", "free fries".' }, ...zipProps },
    },
    async run(a) {
      const zip = str(a.zip) ?? defaultZip();
      const radius = num(a.radius) ?? 10;
      const place = await geocodeZip(zip);
      startDiningRefresh(place, radius);
      const ws = words(str(a.query));
      const offers = diningSnapshot(place, radius).offers.filter((o) => !ws.length || matches(`${o.brand} ${o.title} ${o.description}`, ws));
      return {
        count: offers.length,
        offers: offers.slice(0, 60).map((o) => ({
          restaurant: o.brand, offer: o.title, details: o.description || undefined, price: o.priceLabel || undefined, kind: o.kind,
          code: o.couponCode ?? undefined, days: o.days?.map((d) => DAYS[d]) ?? undefined, validThrough: o.validTo ?? undefined,
          appRequired: o.appRequired || undefined, terms: o.terms || undefined, source: o.sourceUrl,
        })),
      };
    },
  },
  {
    name: 'happy_hours_and_specials',
    description: 'Happy hours and daily food/drink specials at Plano-area restaurants and bars (from the Specials tab).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to match in the venue name, cuisine or deal, e.g. "margarita", "wings", "sushi".' },
        day: { type: 'string', enum: DAYS, description: 'Only daily specials on this day.' },
        city: { type: 'string', description: 'Only venues in this city, e.g. "Plano", "Frisco".' },
        limit: { type: 'number', description: 'Max venues, 1–60 (default 20).' },
      },
    },
    async run(a) {
      const data = JSON.parse(await readFile(join(config.root, 'public', 'specials-data', 'plano-happy-hours.json'), 'utf8'));
      const ws = words(str(a.query));
      const day = str(a.day)?.toLowerCase(), city = str(a.city)?.toLowerCase();
      const venues = (data.venues as any[]).filter((v) => {
        const specials = (v.daily_specials ?? []).map((s: any) => `${s.day} ${s.special}`).join(' ');
        return (!city || String(v.city).toLowerCase() === city)
          && (!day || (v.daily_specials ?? []).some((s: any) => String(s.day).toLowerCase().includes(day)))
          && (!ws.length || matches(`${v.name} ${v.category} ${(v.happy_hour?.deals ?? []).join(' ')} ${specials}`, ws));
      });
      const limit = Math.min(60, Math.max(1, Math.round(num(a.limit) ?? 20)));
      return {
        dataAsOf: data.generated_date, matched: venues.length,
        venues: venues.slice(0, limit).map((v) => ({
          name: v.name, category: v.category, address: v.address, phone: v.phone ?? undefined, website: v.website ?? undefined,
          happyHour: v.happy_hour ?? undefined,
          dailySpecials: (day ? v.daily_specials?.filter((s: any) => String(s.day).toLowerCase().includes(day)) : v.daily_specials) || undefined,
        })),
      };
    },
  },
];
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function saved(id: string) {
  const row = db.prepare('SELECT body, updated_at FROM lists WHERE id = ?').get(id) as { body: string; updated_at: number } | undefined;
  return { items: row ? JSON.parse(row.body) : [], updated: row ? new Date(row.updated_at).toISOString() : null };
}

// ---------- JSON-RPC ----------
type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };
const ok = (id: Rpc['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });
const fail = (id: Rpc['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export async function handleRpc(msg: Rpc): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return fail(msg?.id, -32600, 'Invalid request');
  const isNotification = msg.id === undefined;
  if (isNotification) return null; // notifications/initialized, notifications/cancelled, …
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return ok(msg.id, {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ad-week', title: 'Ad Week deals', version: '0.1.0' },
        instructions: "Ad Week knows this week's grocery sale prices from DFW weekly ads, the user's shopping list and watches, "
          + 'restaurant deals, and Plano-area happy hours. Start with deals_overview or search_deals. Prices are from store ads; '
          + 'mention the store and when the ad ends. ZIP defaults to the one the user last used in the app.',
      });
    }
    case 'ping':
      return ok(msg.id, {});
    case 'tools/list':
      return ok(msg.id, { tools: TOOLS.map(({ run, ...t }) => t) });
    case 'tools/call': {
      const tool = TOOL_BY_NAME.get(msg.params?.name);
      if (!tool) return fail(msg.id, -32602, `Unknown tool: ${msg.params?.name}`);
      try {
        const out = await tool.run(msg.params?.arguments ?? {});
        return ok(msg.id, { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] });
      } catch (e: any) {
        if (!(e instanceof UserError)) console.error(`[mcp] ${tool.name}:`, e);
        return ok(msg.id, { content: [{ type: 'text', text: e.message || String(e) }], isError: true });
      }
    }
    default:
      return fail(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

function reply(res: ServerResponse, status: number, body?: unknown) {
  res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

/** API key from "Authorization: Bearer <key>" (or a bare key) or "X-API-Key: <key>", compared in constant time. */
function keyMatches(token: string, req: IncomingMessage) {
  const auth = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
  const header = req.headers['x-api-key'];
  const given = [auth, Array.isArray(header) ? header[0] : header].filter((v): v is string => !!v);
  const want = Buffer.from(token);
  return given.some((g) => { const b = Buffer.from(g); return b.length === want.length && timingSafeEqual(b, want); });
}

/** HTTP entry for /mcp. */
export async function handleMcp(req: IncomingMessage, res: ServerResponse) {
  // Block web pages from other sites calling this from a browser (DNS-rebinding protection).
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) return reply(res, 403, fail(null, -32000, 'Forbidden origin'));
  const token = process.env.ADWEEK_MCP_TOKEN;
  if (token && !keyMatches(token, req)) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="ad-week"');
    return reply(res, 401, fail(null, -32001, 'Unauthorized: send the Ad Week API key as "Authorization: Bearer <key>" or "X-API-Key: <key>".'));
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return reply(res, 405, fail(null, -32000, 'Method not allowed: this server only answers POST (no SSE stream).'));
  }
  let body: any;
  try {
    let s = '';
    for await (const chunk of req) {
      s += chunk;
      if (s.length > 1_000_000) throw new Error('too large');
    }
    body = JSON.parse(s);
  } catch {
    return reply(res, 400, fail(null, -32700, 'Parse error'));
  }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(handleRpc))).filter(Boolean);
    return out.length ? reply(res, 200, out) : reply(res, 202);
  }
  const out = await handleRpc(body);
  return out ? reply(res, 200, out) : reply(res, 202);
}
