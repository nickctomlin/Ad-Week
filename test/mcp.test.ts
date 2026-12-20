import { test } from 'node:test';
import assert from 'node:assert/strict';

// Each test file runs in its own process. Never alter the user's database.
process.env.DB_PATH = ':memory:';
const { db } = await import('../src/db.ts');
const { handleRpc } = await import('../src/mcp.ts');
const { CHAINS } = await import('../src/sources/types.ts');

// Seed everything the tools would otherwise fetch: ZIP geocode, store lookup, a fresh ingest run, deals.
const now = Date.now();
db.prepare('INSERT INTO http_cache (key, body, fetched_at) VALUES (?, ?, ?)').run('https://api.zippopotam.us/us/75024',
  JSON.stringify({ places: [{ 'place name': 'Plano', 'state abbreviation': 'TX', latitude: '33.07', longitude: '-96.80' }] }), now);
db.prepare(`INSERT INTO stores (id, chain, name, address, lat, lng, source, updated_at) VALUES (?, ?, ?, ?, 33.07, -96.80, 'openstreetmap', 0)`)
  .run('osm:aldi1', 'aldi', 'ALDI', '1 Main St, Plano');
for (const c of CHAINS) {
  db.prepare('INSERT INTO zip_stores (zip, chain, store_id, searched_at) VALUES (?, ?, ?, ?)').run('75024', c.id, c.id === 'aldi' ? 'osm:aldi1' : null, now);
}
db.prepare(`INSERT INTO ingest_runs (source, chain, scope, zip, started_at, finished_at, status, deal_count, valid_to)
  VALUES ('flipp', 'aldi', '75024', '75024', ?, ?, 'ok', 2, '2999-01-01T00:00:00Z')`).run(now, now);
db.prepare('INSERT INTO tracked_zips (zip, last_requested) VALUES (?, ?)').run('75024', now);
const deal = db.prepare(`INSERT INTO deals (id, source, chain, zone, item_name, category, dept, sale_price, regular_price,
  sold_by, is_sale, fetched_at, valid_to) VALUES (?, 'flipp', 'aldi', '75024', ?, ?, ?, ?, ?, 'package', 1, 0, '2999-01-01T00:00:00Z')`);
deal.run('t:thighs', 'Boneless Chicken Thighs', 'meat', 'meat', 1.99, 3.49);
deal.run('t:apples', 'Honeycrisp Apples', 'produce', 'produce', 0.99, 1.29);
db.prepare('INSERT INTO lists (id, body, updated_at) VALUES (?, ?, ?)').run('default', JSON.stringify([{ id: 'x', item: 'Eggs', qty: 1 }]), now);

const call = async (name: string, args = {}) => {
  const res: any = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  assert.ok(res.result, JSON.stringify(res));
  return { isError: !!res.result.isError, text: res.result.content[0].text as string };
};

test('initialize negotiates a protocol version and advertises tools', async () => {
  const res: any = await handleRpc({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(res.result.protocolVersion, '2025-03-26');
  assert.ok(res.result.capabilities.tools);
  const unknown: any = await handleRpc({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.match(unknown.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('tools/list exposes the deal tools without their implementations', async () => {
  const res: any = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = res.result.tools.map((t: any) => t.name);
  for (const n of ['search_deals', 'deals_overview', 'get_shopping_list', 'get_watches', 'restaurant_offers', 'happy_hours_and_specials']) assert.ok(names.includes(n), n);
  assert.ok(res.result.tools.every((t: any) => t.inputSchema && !('run' in t)));
});

test('search_deals filters by words, defaults to the last-used ZIP, and sorts by % off', async () => {
  const chicken = JSON.parse((await call('search_deals', { query: 'chicken thigh' })).text);
  assert.equal(chicken.zip, '75024');
  assert.equal(chicken.matched, 1);
  assert.equal(chicken.deals[0].item, 'Boneless Chicken Thighs');
  assert.equal(chicken.deals[0].store, 'ALDI');
  assert.equal(chicken.deals[0].percentOff, 43);
  const all = JSON.parse((await call('search_deals', {})).text);
  assert.deepEqual(all.deals.map((d: any) => d.item), ['Boneless Chicken Thighs', 'Honeycrisp Apples']);
  const cheap = JSON.parse((await call('search_deals', { max_price: 1 })).text);
  assert.deepEqual(cheap.deals.map((d: any) => d.item), ['Honeycrisp Apples']);
});

test('bad arguments come back as tool errors, not protocol errors', async () => {
  const r = await call('search_deals', { zip: 'abc' });
  assert.equal(r.isError, true);
  assert.match(r.text, /5-digit/);
  const missing: any = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope' } });
  assert.equal(missing.error.code, -32602);
});

test('shopping list and happy hours are readable', async () => {
  assert.equal(JSON.parse((await call('get_shopping_list')).text).items[0].item, 'Eggs');
  assert.deepEqual(JSON.parse((await call('get_watches')).text).items, []);
  const hh = JSON.parse((await call('happy_hours_and_specials', { query: 'margarita', limit: 3 })).text);
  assert.ok(hh.matched > 0 && hh.venues.length <= 3);
  const overview = JSON.parse((await call('deals_overview')).text);
  assert.equal(overview.totalDeals, 2);
  assert.equal(overview.dealsByStore.ALDI, 2);
});
