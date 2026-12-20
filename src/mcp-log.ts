// Records what AI agents ask the MCP server (mcp.ts) and serves it to the MCP activity page
// (public/mcp-activity.html). The API key is never stored.
import type { IncomingMessage } from 'node:http';
import { db } from './db.ts';

const KEEP_ROWS = 5000;
const OUTPUT_CAP = 6000;

export type Caller = { user: string | null; ip: string | null; client: string | null; userAgent: string | null };
export type CallRecord = {
  method: string; tool?: string | null; args?: unknown; status: 'ok' | 'error' | 'denied';
  durationMs: number; output?: string | null;
};

const header = (req: IncomingMessage, name: string) => {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v)?.trim() || null;
};

// MCP is stateless here, so a client names itself only in its "initialize" call. Remember that name
// per caller so its later tool calls are labeled too (resets when the server restarts).
const clientNames = new Map<string, string>();
const callerKey = (c: Pick<Caller, 'user' | 'ip' | 'userAgent'>) => `${c.user ?? c.ip}|${c.userAgent ?? ''}`;

/** Who is calling: the Tailscale user (set by `tailscale serve`), else the network address. */
export function callerOf(req: IncomingMessage): Caller {
  // tailscale serve adds these for requests from tailnet users; the name may be percent-encoded.
  const login = header(req, 'tailscale-user-login');
  let name = header(req, 'tailscale-user-name');
  try { if (name) name = decodeURIComponent(name); } catch { /* keep as sent */ }
  const forwarded = header(req, 'x-forwarded-for')?.split(',')[0].trim();
  let ip = (forwarded || req.socket.remoteAddress || '').replace(/^::ffff:/, '') || null;
  if (ip === '::1' || ip === '127.0.0.1') ip = 'this server';
  const c = { user: login ? (name && name !== login ? `${name} (${login})` : login) : null, ip, userAgent: header(req, 'user-agent') };
  return { ...c, client: clientNames.get(callerKey(c)) ?? null };
}

/** Remember an agent's own name from its initialize call ({ name, version }). */
export function noteClient(caller: Caller, info: unknown) {
  const i = info as { name?: unknown; title?: unknown; version?: unknown } | undefined;
  const name = typeof i?.title === 'string' ? i.title : typeof i?.name === 'string' ? i.name : null;
  if (!name) return;
  caller.client = [name, typeof i?.version === 'string' ? i.version : ''].join(' ').trim().slice(0, 80);
  clientNames.set(callerKey(caller), caller.client);
}

let sincePrune = 0;
export function recordCall(caller: Caller, r: CallRecord) {
  try {
    db.prepare(`INSERT INTO mcp_calls (at, method, tool, args, status, duration_ms, out_chars, output, user, ip, client, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      Date.now(), r.method, r.tool ?? null, r.args === undefined ? null : JSON.stringify(r.args).slice(0, 2000), r.status,
      Math.round(r.durationMs), r.output?.length ?? 0, r.output ? r.output.slice(0, OUTPUT_CAP) : null,
      caller.user, caller.ip, caller.client, caller.userAgent?.slice(0, 200) ?? null);
    if (++sincePrune >= 100) {
      sincePrune = 0;
      db.prepare('DELETE FROM mcp_calls WHERE id <= (SELECT MAX(id) FROM mcp_calls) - ?').run(KEEP_ROWS);
    }
  } catch (e: any) {
    console.error('[mcp] could not record call:', e.message); // logging must never break the agent's request
  }
}

const parseArgs = (s: string | null) => { try { return s ? JSON.parse(s) : null; } catch { return s; } };
const who = (r: { user: string | null; ip: string | null }) => r.user ?? r.ip ?? 'unknown';
const DAY = 24 * 60 * 60 * 1000;

/** Recent calls plus totals for the activity page. */
export function activity(opts: { limit?: number; tool?: string | null; who?: string | null; since?: number } = {}) {
  const since = opts.since ?? Date.now() - 7 * DAY;
  const rows = db.prepare(`SELECT id, at, method, tool, args, status, duration_ms, out_chars, user, ip, client, user_agent
    FROM mcp_calls WHERE at >= ? ORDER BY id DESC`).all(since) as any[];
  const filtered = rows.filter((r) => (!opts.tool || r.tool === opts.tool || (!r.tool && r.method === opts.tool)) && (!opts.who || who(r) === opts.who));
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const tally = (key: (r: any) => string) => Object.entries(rows.reduce<Record<string, number>>((m, r) => ((m[key(r)] = (m[key(r)] ?? 0) + 1), m), {}))
    .sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
  const toolCalls = rows.filter((r) => r.method === 'tools/call');
  const callers = new Map<string, { who: string; client: string | null; userAgent: string | null; lastAt: number; calls: number; denied: number }>();
  for (const r of rows) {
    const c = callers.get(who(r)) ?? { who: who(r), client: r.client, userAgent: r.user_agent, lastAt: r.at, calls: 0, denied: 0 };
    c.calls++;
    if (r.status === 'denied') c.denied++;
    c.client ??= r.client;
    callers.set(c.who, c);
  }
  return {
    since,
    summary: {
      calls: rows.length,
      today: rows.filter((r) => r.at >= startOfToday.getTime()).length,
      toolCalls: toolCalls.length,
      errors: rows.filter((r) => r.status === 'error').length,
      denied: rows.filter((r) => r.status === 'denied').length,
      avgMs: toolCalls.length ? Math.round(toolCalls.reduce((s, r) => s + r.duration_ms, 0) / toolCalls.length) : null,
      avgTokens: toolCalls.length ? Math.round(toolCalls.reduce((s, r) => s + r.out_chars, 0) / toolCalls.length / 3.5) : null,
      lastAt: rows[0]?.at ?? null,
    },
    byTool: tally((r) => r.tool ?? r.method),
    callers: [...callers.values()],
    calls: filtered.slice(0, Math.min(500, Math.max(1, opts.limit ?? 200))).map((r) => ({
      id: r.id, at: r.at, method: r.method, tool: r.tool, args: parseArgs(r.args), status: r.status,
      ms: r.duration_ms, tokens: Math.round(r.out_chars / 3.5), who: who(r), user: r.user, ip: r.ip, client: r.client, userAgent: r.user_agent,
    })),
  };
}

/** What the agent received for one call. */
export function callOutput(id: number) {
  const row = db.prepare('SELECT output, out_chars FROM mcp_calls WHERE id = ?').get(id) as { output: string | null; out_chars: number } | undefined;
  return row ? { output: row.output, truncated: (row.output?.length ?? 0) < row.out_chars } : null;
}
