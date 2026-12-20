// SQLite storage (node:sqlite, built into Node 24+). One file, no native build.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config.ts';

mkdirSync(dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);

// Deals are a cache of re-fetchable data, so schema changes just rebuild the table and force a re-ingest
// (raw HTTP responses stay cached, so this is fast).
const dealCols = new Set((db.prepare('PRAGMA table_info(deals)').all() as { name: string }[]).map((c) => c.name));
if (dealCols.size && !dealCols.has('dept')) {
  db.exec('DROP TABLE deals');
  db.exec("DROP TABLE IF EXISTS ingest_runs");
}

db.exec(`
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS http_cache (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,          -- 'kroger:<locationId>' or 'osm:<type><id>'
  chain TEXT NOT NULL,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  source TEXT NOT NULL,         -- 'kroger-api' | 'openstreetmap'
  updated_at INTEGER NOT NULL
);

-- Which stores were found around a ZIP (25 mi search), so lookups are cached.
CREATE TABLE IF NOT EXISTS zip_stores (
  zip TEXT NOT NULL,
  chain TEXT NOT NULL,
  store_id TEXT,                -- NULL row = searched, nothing found
  searched_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS zip_stores_zip ON zip_stores(zip);

CREATE TABLE IF NOT EXISTS deals (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,         -- 'kroger-api' | 'flipp'
  chain TEXT NOT NULL,
  store_id TEXT,                -- set for store-level prices (Kroger API)
  zone TEXT,                    -- set for flyer prices: the ZIP the flyer was fetched for
  item_name TEXT NOT NULL,
  canonical TEXT,               -- dinner ingredient this prices; NULL = display-only deal (fruit, snacks...)
  category TEXT NOT NULL,
  dept TEXT NOT NULL,           -- store department for the Deals tab (see departments.ts)
  sale_price REAL,              -- price per sold unit (per lb if sold_by='weight', else per package); NULL = promo only
  promo_text TEXT,              -- e.g. "Buy 2 Get 1 Free" when the ad gives no single price
  regular_price REAL,
  sold_by TEXT NOT NULL,        -- 'weight' | 'package'
  pkg_qty REAL,                 -- package size in the canonical's base unit
  size_estimated INTEGER NOT NULL DEFAULT 0,
  unit_price REAL,
  unit_price_unit TEXT,
  limit_qty INTEGER,
  is_sale INTEGER NOT NULL,
  note TEXT,
  valid_from TEXT,
  valid_to TEXT,
  source_url TEXT,
  image_url TEXT,               -- ad clipping (flyers) or product photo (Kroger API)
  flyer_id INTEGER,
  flyer_item_id INTEGER,
  fetched_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deals_zone ON deals(zone, chain);
CREATE INDEX IF NOT EXISTS deals_store ON deals(store_id);

-- One row per (source, scope) ingestion attempt; latest row wins for freshness.
CREATE TABLE IF NOT EXISTS ingest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  chain TEXT NOT NULL,
  scope TEXT NOT NULL,          -- ZIP for flyers, store id for Kroger API
  zip TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,         -- 'running' | 'ok' | 'empty' | 'error' | 'skipped'
  message TEXT,
  deal_count INTEGER DEFAULT 0,
  valid_to TEXT
);
CREATE INDEX IF NOT EXISTS ingest_runs_zip ON ingest_runs(zip, chain);

CREATE TABLE IF NOT EXISTS recipe_pools (
  key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Your shopping list (one list; Ad Week is single-user). Stored here so every device sees the same list.
CREATE TABLE IF NOT EXISTS lists (
  id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One price per item per ad week, kept across weeks (deals themselves are replaced each refresh).
-- week = the Wednesday the ad week starts (DFW ads run Wed–Tue). item_key identifies the same item
-- across weeks (see src/history.ts). For Kroger shelf prices at several stores, the lowest is kept.
CREATE TABLE IF NOT EXISTS price_history (
  week TEXT NOT NULL,
  item_key TEXT NOT NULL,
  chain TEXT NOT NULL,
  item_name TEXT NOT NULL,
  canonical TEXT,
  price REAL NOT NULL,          -- price per sold unit (per lb if sold by weight)
  regular_price REAL,
  unit_price REAL,
  unit TEXT,
  is_sale INTEGER NOT NULL,
  PRIMARY KEY (week, item_key)
);
CREATE INDEX IF NOT EXISTS price_history_key ON price_history(item_key);

CREATE TABLE IF NOT EXISTS tracked_zips (
  zip TEXT PRIMARY KEY,
  last_requested INTEGER NOT NULL
);

-- Public product photos are cached separately from price data and bounded to 32 MB by images.ts.
CREATE TABLE IF NOT EXISTS product_images (
  path TEXT PRIMARY KEY,
  body BLOB NOT NULL,
  content_type TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);

-- Every MCP request an AI agent makes (see mcp.ts), for the MCP activity page. Pruned to the newest rows.
CREATE TABLE IF NOT EXISTS mcp_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,          -- ms since epoch
  method TEXT NOT NULL,         -- 'tools/call', 'initialize', 'tools/list', 'unauthorized', …
  tool TEXT,
  args TEXT,                    -- JSON
  status TEXT NOT NULL,         -- 'ok' | 'error' | 'denied'
  duration_ms INTEGER NOT NULL,
  out_chars INTEGER NOT NULL,   -- size of what the agent received
  output TEXT,                  -- the text it received (capped)
  user TEXT,                    -- Tailscale user, when the request came through Tailscale
  ip TEXT,
  client TEXT,                  -- the app's own name from MCP initialize, e.g. "BonzAI 1.2"
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS mcp_calls_at ON mcp_calls(at);

-- Independent restaurant offers and area discovery cache; grocery records are unaffected.
CREATE TABLE IF NOT EXISTS dining_cache (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL
);
`);

// Bump when deal parsing changes (prices, units, departments). Saved deals are then rebuilt on the next
// visit or scheduled refresh, re-reading the cached ads, instead of showing stale numbers until the ads
// expire. History: 2 = sized produce bags ("Per 2-Lb. Bag") priced per package, not per pound.
const DEALS_VERSION = 2;
if (((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version) < DEALS_VERSION) {
  db.exec('DELETE FROM ingest_runs');
  db.exec(`PRAGMA user_version = ${DEALS_VERSION}`);
}
