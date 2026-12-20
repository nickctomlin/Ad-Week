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
import { matchCount, minMatches, parseQuery, wantsCheapest } from './search.ts';
import { callerOf, noteClient, recordCall, type Caller } from './mcp-log.ts';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const RADII = [5, 10, 15, 25];
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

type Args = Record<string, unknown>;
type Tool = { name: string; description: string; inputSchema: object; run: (a: Args) => Promise<unknown> | unknown };

// ---------- argument helpers ----------
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (v == null || v === '' ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Items matching a search (see search.ts), best matches first; ties keep their order. No query keeps everything. */
function searchItems<T>(items: T[], query: unknown, text: (x: T) => string) {
  const terms = parseQuery(str(query));
  if (!terms.length) return { terms, hits: items.map((item) => ({ item, score: 0 })) };
  const need = minMatches(terms);
  const hits = items.map((item) => ({ item, score: matchCount(terms, text(item)) })).filter((h) => h.score >= need);
  return { terms, hits: hits.sort((x, y) => y.score - x.score) };
}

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
  zip: { type: 'string', description: '5-digit ZIP (default: last used in the app)' },
  radius: { type: 'number', enum: RADII, description: 'Miles (default 10)' },
};

// ---------- compact text output ----------
// Answers are one line per result in plain text, not JSON: small local models often have a 16k-token
// context, and JSON keys and indentation used to cost several times more tokens for the same facts.
const money = (n: number) => `$${n.toFixed(2)}`;
const shortDate = (iso: string | null | undefined) => (iso ? `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}` : null);
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const limitOf = (v: unknown, dflt: number, max: number) => Math.min(max, Math.max(1, Math.round(num(v) ?? dflt)));

// ---------- tools ----------
const TOOLS: Tool[] = [
  {
    name: 'search_deals',
    description: "Search this week's grocery sale prices from local store ads. One line per deal: item | store (miles) | price (regular, % off) | usual price | ad end date.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Item words, e.g. "chicken thighs". For raw meat also set department "meat".' },
        chain: { type: 'string', enum: CHAINS.map((c) => c.id) },
        department: { type: 'string', enum: DEPARTMENTS.map((d) => d.id) },
        max_price: { type: 'number' },
        min_percent_off: { type: 'number' },
        sort: { type: 'string', enum: ['percent_off', 'price', 'unit_price'], description: 'Default percent_off' },
        limit: { type: 'number', description: 'Default 10, max 40' },
        ...zipProps,
      },
    },
    async run(a) {
      const { zip, radius, lookup } = await area(a);
      trackZip(zip);
      if (isStale(zip) && !getJob(zip)?.running) startIngest(zip);
      const chain = str(a.chain), dept = str(a.department);
      const maxPrice = num(a.max_price), minOff = num(a.min_percent_off);
      const filtered = dealsForDisplay(zip, lookup.stores).filter((d) => (!chain || d.chain === chain) && (!dept || d.dept === dept)
        && (maxPrice == null || (d.salePrice != null && d.salePrice <= maxPrice))
        && (minOff == null || (d.percentOff ?? 0) >= minOff));
      const { terms, hits } = searchItems(filtered, a.query, (d) => `${d.item} ${d.canonicals.join(' ')} ${d.promoText ?? ''}`);
      const sort = str(a.sort) ?? (wantsCheapest(str(a.query)) ? 'price' : 'percent_off');
      const inf = (v: number | null | undefined) => v ?? Infinity;
      // Best text match first; then real ingredient matches ("chicken thighs") above brand-name hits
      // ("Chicken of the Sea"); then the requested order.
      const ingredient = (d: (typeof filtered)[number]) => (terms.length && matchCount(terms, d.canonicals.join(' ')) < terms.length ? 1 : 0);
      hits.sort((x, y) => y.score - x.score || ingredient(x.item) - ingredient(y.item) || (
        sort === 'price' ? inf(x.item.salePrice) - inf(y.item.salePrice)
          : sort === 'unit_price' ? inf(x.item.unitPrice) - inf(y.item.unitPrice)
            : (y.item.percentOff ?? -1) - (x.item.percentOff ?? -1)));
      const deals = hits.map((h) => h.item);
      const partial = terms.length > 2 && hits.length && hits[0].score < terms.length ? ' No item matched every word; closest matches first.' : '';
      const shown = deals.slice(0, limitOf(a.limit, 10, 40));
      const lines = shown.map((d) => {
        const price = d.salePrice != null ? `${money(d.salePrice)}${d.priceUnit ? `/${d.priceUnit}` : ''}` : '';
        const parts = [clip(d.item, 70), d.store ? `${d.store.name} ${d.store.distance}mi${d.otherStores ? ` +${d.otherStores} more` : ''}` : d.chainName];
        let deal = [price, d.promoText ? clip(d.promoText, 40) : ''].filter(Boolean).join(' ');
        if (d.regularPrice != null) deal += ` (reg ${money(d.regularPrice)}${d.percentOff ? `, ${d.percentOff}% off` : ''})`;
        if (d.unitPrice != null && !price.startsWith(`${money(d.unitPrice)}/${d.unitPriceUnit}`)) deal += ` [${money(d.unitPrice)}/${d.unitPriceUnit}]`;
        parts.push(deal);
        if (d.history?.usual != null) parts.push(`usual ${money(d.history.usual)}${d.history.low != null && d.history.low < d.history.usual ? `, low ${money(d.history.low)}` : ''}`);
        if (d.limit) parts.push(`limit ${d.limit}`);
        const end = shortDate(d.validTo);
        if (end) parts.push(`ends ${end}`);
        return `- ${parts.join(' | ')}`;
      });
      const loading = getJob(zip)?.running ? " This week's ads are still loading; results may be incomplete." : '';
      const head = `ZIP ${zip}, ${radius} mi: ${deals.length} match${deals.length === 1 ? '' : 'es'}, showing ${shown.length} by ${sort.replace('_', ' ')}.${partial}${loading}`;
      return deals.length ? `${head}\n${lines.join('\n')}` : `${head} Try a simpler word (e.g. "chicken" or "soda") or another department.`;
    },
  },
  {
    name: 'deals_overview',
    description: 'Nearby stores, deal counts by store and department, and when each ad ends. Good first call.',
    inputSchema: { type: 'object', properties: { ...zipProps } },
    async run(a) {
      const { zip, radius, place, lookup } = await area(a);
      const deals = dealsForDisplay(zip, lookup.stores);
      const tally = (key: (d: (typeof deals)[number]) => string) => Object.entries(deals.reduce<Record<string, number>>((m, d) => ((m[key(d)] = (m[key(d)] ?? 0) + 1), m), {}))
        .sort((x, y) => y[1] - x[1]).map(([k, n]) => `${k} ${n}`).join(', ');
      const ads = chainStatuses(zip, lookup.stores, lookup.errors).filter((c) => c.status !== 'no-stores')
        .map((c) => `- ${c.name}: ${c.status}, ${c.storesInRadius} store${c.storesInRadius === 1 ? '' : 's'}${c.validThrough ? `, ends ${shortDate(c.validThrough)}` : ''}`);
      return [
        `${place.city}, ${place.state} ${zip}, ${radius} mi: ${deals.length} deals.`,
        `By store: ${tally((d) => d.chainName)}`,
        `By department: ${tally((d) => d.deptLabel)}`,
        'Ads:', ...ads,
        `Nearest: ${lookup.stores.slice(0, 5).map((s) => `${s.name} ${s.distance}mi`).join(', ')}`,
      ].join('\n');
    },
  },
  {
    name: 'get_shopping_list',
    description: "The user's saved shopping list.",
    inputSchema: { type: 'object', properties: {} },
    run: () => savedText('default', 'Shopping list'),
  },
  {
    name: 'get_watches',
    description: 'Items the user is watching for a sale.',
    inputSchema: { type: 'object', properties: {} },
    run: () => savedText('watches', 'Watches'),
  },
  {
    name: 'restaurant_offers',
    description: 'Current restaurant deals and coupons (fast food and casual chains).',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Restaurant or offer words' }, limit: { type: 'number', description: 'Default 15, max 40' }, ...zipProps },
    },
    async run(a) {
      const zip = str(a.zip) ?? defaultZip();
      const radius = num(a.radius) ?? 10;
      const place = await geocodeZip(zip);
      startDiningRefresh(place, radius);
      const offers = searchItems(diningSnapshot(place, radius).offers, a.query, (o) => `${o.brand} ${o.title} ${o.description}`).hits.map((h) => h.item);
      const shown = offers.slice(0, limitOf(a.limit, 15, 40));
      if (!offers.length) return 'No current restaurant offers match. (Offers refresh in the background; try again later.)';
      return [`${offers.length} offers, showing ${shown.length}.`, ...shown.map((o) => {
        const parts = [`${o.brand}: ${clip(o.title, 80)}`];
        if (o.priceLabel) parts.push(o.priceLabel);
        if (o.couponCode) parts.push(`code ${o.couponCode}`);
        if (o.days?.length) parts.push(o.days.map((d) => DAYS[d].slice(0, 3)).join('/'));
        if (o.appRequired) parts.push('app only');
        if (o.validTo) parts.push(`ends ${shortDate(o.validTo)}`);
        return `- ${parts.join(' | ')}`;
      })].join('\n');
    },
  },
  {
    name: 'happy_hours_and_specials',
    description: 'Happy hours and daily specials at Plano-area restaurants and bars.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Venue, cuisine or drink/food words, e.g. "margarita"' },
        day: { type: 'string', enum: DAYS },
        city: { type: 'string' },
        limit: { type: 'number', description: 'Default 8, max 30' },
      },
    },
    async run(a) {
      const data = JSON.parse(await readFile(join(config.root, 'public', 'specials-data', 'plano-happy-hours.json'), 'utf8'));
      const day = str(a.day)?.toLowerCase(), city = str(a.city)?.toLowerCase();
      const onDay = (s: any) => !day || String(s.day).toLowerCase().includes(day) || /every ?day|daily/i.test(String(s.day));
      const inArea = (data.venues as any[]).filter((v) => (!city || String(v.city).toLowerCase() === city) && (!day || (v.daily_specials ?? []).some(onDay)));
      const venues = searchItems(inArea, a.query, (v) =>
        `${v.name} ${v.category} ${(v.happy_hour?.deals ?? []).join(' ')} ${(v.daily_specials ?? []).map((s: any) => s.special).join(' ')}`).hits.map((h) => h.item);
      const shown = venues.slice(0, limitOf(a.limit, 8, 30));
      if (!venues.length) return 'No venues match. Try fewer words, or drop the day/city filter.';
      return [`${venues.length} venues, showing ${shown.length} (data as of ${data.generated_date}).`, ...shown.map((v) => {
        const hh = v.happy_hour ? ` HH ${[v.happy_hour.days, v.happy_hour.time].filter(Boolean).join(' ')}: ${clip((v.happy_hour.deals ?? []).join('; '), 120)}.` : '';
        const specials = (v.daily_specials ?? []).filter(onDay).slice(0, 3).map((s: any) => `${String(s.day).slice(0, 3)}: ${clip(String(s.special), 80)}`);
        return `- ${v.name} (${v.category}, ${v.city}).${hh}${specials.length ? ` Specials: ${specials.join('; ')}` : ''}`;
      })].join('\n');
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** The shopping list or watches as one short line per item (list items come from public/app.js fromDeal). */
function savedText(id: string, label: string) {
  const row = db.prepare('SELECT body FROM lists WHERE id = ?').get(id) as { body: string } | undefined;
  const items: any[] = row ? JSON.parse(row.body) : [];
  if (!items.length) return `${label}: empty.`;
  const lines = items.map((x) => {
    if (id === 'watches') return `- ${x.label ?? x.query ?? x.canonical}${x.maxPrice != null ? ` (target ${money(x.maxPrice)}${x.unit ? `/${x.unit}` : ''})` : ''}`;
    const parts = [`${x.checked ? '[x] ' : ''}${clip(String(x.title ?? x.label ?? x.name ?? 'item'), 70)}`];
    if (x.qty != null && x.qty !== 1) parts.push(`qty ${x.qty}`);
    if (x.price != null) parts.push(`${money(x.price)}${x.priceUnit ? `/${x.priceUnit}` : ''}`);
    const store = x.store?.name ?? x.chainName;
    if (store) parts.push(store);
    if (x.validTo) parts.push(`ends ${shortDate(x.validTo)}`);
    return `- ${parts.join(' | ')}`;
  });
  return `${label} (${items.length}${id === 'default' ? `, ${items.filter((x) => x.checked).length} checked off` : ''}):\n${lines.join('\n')}`;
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
        instructions: "This week's DFW grocery ad prices, the user's list and watches, restaurant deals, and Plano happy hours. "
          + 'Use search_deals with a short query; name the store and ad end date in answers.',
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
        return ok(msg.id, { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }] });
      } catch (e: any) {
        if (!(e instanceof UserError)) console.error(`[mcp] ${tool.name}:`, e);
        return ok(msg.id, { content: [{ type: 'text', text: e.message || String(e) }], isError: true });
      }
    }
    default:
      return fail(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

/** Answer one message and record it for the MCP activity page (pings and notifications aren't recorded). */
export async function answer(msg: Rpc, caller: Caller): Promise<object | null> {
  const started = performance.now();
  if (msg?.method === 'initialize') noteClient(caller, msg.params?.clientInfo);
  const out: any = await handleRpc(msg);
  if (!out || msg?.method === 'ping') return out;
  const isCall = msg?.method === 'tools/call';
  const result = out.result;
  recordCall(caller, {
    method: typeof msg?.method === 'string' ? msg.method : 'invalid',
    tool: isCall ? String(msg.params?.name ?? '') || null : null,
    args: isCall ? (msg.params?.arguments ?? {}) : undefined,
    status: out.error || result?.isError ? 'error' : 'ok',
    durationMs: performance.now() - started,
    output: out.error ? out.error.message
      : isCall ? result?.content?.[0]?.text ?? null
        : msg.method === 'tools/list' ? `Listed ${result.tools.length} tools`
          : msg.method === 'initialize' ? `Connected (protocol ${result.protocolVersion})` : null,
  });
  return out;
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
  const caller = callerOf(req);
  const origin = req.headers.origin;
  let foreign = true;
  try { foreign = !!origin && new URL(origin).host !== req.headers.host; } catch { /* unparseable Origin counts as foreign */ }
  if (origin && foreign) {
    recordCall(caller, { method: 'forbidden-origin', status: 'denied', durationMs: 0, output: `Blocked a browser request from ${origin.slice(0, 100)}` });
    return reply(res, 403, fail(null, -32000, 'Forbidden origin'));
  }
  const token = process.env.ADWEEK_MCP_TOKEN;
  if (token && !keyMatches(token, req)) {
    recordCall(caller, { method: 'unauthorized', status: 'denied', durationMs: 0, output: 'Missing or wrong API key' });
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
    const out = (await Promise.all(body.map((m) => answer(m, caller)))).filter(Boolean);
    return out.length ? reply(res, 200, out) : reply(res, 202);
  }
  const out = await answer(body, caller);
  return out ? reply(res, 200, out) : reply(res, 202);
}
