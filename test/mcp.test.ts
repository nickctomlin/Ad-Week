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
db.prepare('INSERT INTO lists (id, body, updated_at) VALUES (?, ?, ?)').run('default', JSON.stringify([{ id: 'x', title: 'Eggs', qty: 1 }]), now);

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
  const chicken = (await call('search_deals', { query: 'chicken thigh' })).text;
  assert.match(chicken, /^ZIP 75024, 10 mi: 1 match, showing 1/);
  assert.match(chicken, /- Boneless Chicken Thighs \| ALDI 0mi \| \$1\.99\/\S+ \(reg \$3\.49, 43% off\)/);
  const all = (await call('search_deals', {})).text.split('\n').slice(1);
  assert.deepEqual(all.map((l) => l.split(' | ')[0]), ['- Boneless Chicken Thighs', '- Honeycrisp Apples']);
  const cheap = (await call('search_deals', { max_price: 1 })).text;
  assert.ok(cheap.includes('Honeycrisp') && !cheap.includes('Chicken'));
});

test('a query ranks real ingredient matches above brand-name hits', async () => {
  db.prepare(`INSERT INTO deals (id, source, chain, zone, item_name, category, dept, sale_price, regular_price, sold_by, is_sale, fetched_at, valid_to, canonical)
    VALUES ('t:tuna', 'flipp', 'aldi', '75024', 'Chicken of the Sea Tuna', 'pantry', 'pantry', 1, 4, 'package', 1, 0, '2999-01-01T00:00:00Z', NULL)`).run();
  db.prepare("UPDATE deals SET canonical = 'chicken thighs' WHERE id = 't:thighs'").run();
  const lines = (await call('search_deals', { query: 'chicken' })).text.split('\n').slice(1);
  assert.match(lines[0], /Boneless Chicken Thighs/); // 43% off beats the tuna's 75% off because it's real chicken
  assert.match(lines[1], /Chicken of the Sea/);
  db.prepare("DELETE FROM deals WHERE id = 't:tuna'").run();
});

test('bad arguments come back as tool errors, not protocol errors', async () => {
  const r = await call('search_deals', { zip: 'abc' });
  assert.equal(r.isError, true);
  assert.match(r.text, /5-digit/);
  const missing: any = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope' } });
  assert.equal(missing.error.code, -32602);
});

test('list, watches, overview and happy hours answer in short text', async () => {
  assert.equal((await call('get_shopping_list')).text, 'Shopping list (1, 0 checked off):\n- Eggs');
  assert.equal((await call('get_watches')).text, 'Watches: empty.');
  const hh = (await call('happy_hours_and_specials', { query: 'margarita', limit: 3 })).text.split('\n');
  assert.match(hh[0], /^\d+ venues, showing 3/);
  assert.equal(hh.length, 4);
  const overview = (await call('deals_overview')).text;
  assert.match(overview, /75024, 10 mi: 2 deals\./);
  assert.match(overview, /By store: ALDI 2/);
});

test('calls are logged with who made them, never with the API key', async () => {
  const { answer } = await import('../src/mcp.ts');
  const { activity, callOutput } = await import('../src/mcp-log.ts');
  db.exec('DELETE FROM mcp_calls');
  const caller = { user: 'Nick (nick@example.com)', ip: '100.1.2.3', client: null, userAgent: 'BonzAI/2' };
  await answer({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'BonzAI', version: '2.1' } } }, caller);
  await answer({ jsonrpc: '2.0', method: 'notifications/initialized' }, caller);
  await answer({ jsonrpc: '2.0', id: 2, method: 'ping' }, caller);
  await answer({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_deals', arguments: { query: 'apples' } } }, caller);
  await answer({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_deals', arguments: { zip: 'abc' } } }, caller);

  const a = activity();
  assert.deepEqual(a.calls.map((c) => [c.method, c.tool, c.status]), [
    ['tools/call', 'search_deals', 'error'], ['tools/call', 'search_deals', 'ok'], ['initialize', null, 'ok']]);
  assert.equal(a.calls[1].client, 'BonzAI 2.1');
  assert.deepEqual(a.calls[1].args, { query: 'apples' });
  assert.deepEqual(a.callers.map((c) => [c.who, c.calls]), [['Nick (nick@example.com)', 3]]);
  assert.equal(a.summary.toolCalls, 2);
  assert.equal(a.summary.errors, 1);
  assert.match(callOutput(a.calls[1].id)!.output!, /Honeycrisp Apples/);
  assert.deepEqual(activity({ tool: 'initialize' }).calls.length, 1);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM mcp_calls').all()).includes('testkey'));
});

test('the HTTP handler names Tailscale users and records rejected keys', async () => {
  const { handleMcp } = await import('../src/mcp.ts');
  const { activity } = await import('../src/mcp-log.ts');
  const { Readable } = await import('node:stream');
  db.exec('DELETE FROM mcp_calls');
  process.env.ADWEEK_MCP_TOKEN = 'testkey';
  const send = async (headers: Record<string, string>, body: object) => {
    const req: any = Readable.from([JSON.stringify(body)]);
    Object.assign(req, { method: 'POST', headers: { host: 'x', ...headers }, socket: { remoteAddress: '::ffff:192.168.50.20' } });
    let status = 0;
    const res: any = { setHeader() {}, writeHead(s: number) { status = s; }, end() {} };
    await handleMcp(req, res);
    return status;
  };
  assert.equal(await send({ 'x-api-key': 'testkey', 'tailscale-user-login': 'nick@example.com', 'tailscale-user-name': 'Nick%20T' },
    { jsonrpc: '2.0', id: 1, method: 'tools/list' }), 200);
  assert.equal(await send({ authorization: 'Bearer wrong' }, { jsonrpc: '2.0', id: 1, method: 'tools/list' }), 401);
  delete process.env.ADWEEK_MCP_TOKEN;
  const calls = activity().calls;
  assert.deepEqual(calls.map((c) => [c.who, c.method, c.status]), [
    ['192.168.50.20', 'unauthorized', 'denied'], ['Nick T (nick@example.com)', 'tools/list', 'ok']]);
});
