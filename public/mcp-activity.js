// MCP activity page: shows what AI agents asked the Ad Week MCP server (/api/mcp-activity).
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = new Intl.NumberFormat();
const REFRESH_MS = 15_000;

const state = { days: 7, tool: null, who: null, open: new Set(), outputs: new Map(), data: null };

function ago(at) {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
const exact = (at) => new Date(at).toLocaleString();

const LABELS = { 'tools/call': 'Tool call', 'tools/list': 'Listed tools', initialize: 'Connected', unauthorized: 'Wrong or missing key', 'forbidden-origin': 'Blocked browser request' };

function argsText(args) {
  if (args == null || typeof args !== 'object') return args ? String(args) : '';
  const parts = Object.entries(args).map(([k, v]) => `${k}: ${typeof v === 'string' ? `“${v}”` : JSON.stringify(v)}`);
  return parts.length ? parts.join(', ') : 'no arguments';
}

function clientText(c) {
  if (c.client) return c.client;
  if (c.userAgent) return c.userAgent.length > 60 ? `${c.userAgent.slice(0, 57)}…` : c.userAgent;
  return '';
}

function renderStats(s) {
  const tile = (value, label, cls = '') => `<div class="mcpa-stat ${cls}"><b>${value}</b><span>${label}</span></div>`;
  $('#stats').innerHTML = [
    tile(fmt.format(s.today), 'requests today'),
    tile(fmt.format(s.toolCalls), `tool calls (${state.days === 1 ? '24 h' : `${state.days} days`})`),
    tile(s.avgTokens != null ? `~${fmt.format(s.avgTokens)}` : '—', 'tokens per answer'),
    tile(s.avgMs != null ? `${fmt.format(s.avgMs)} ms` : '—', 'average answer time'),
    tile(fmt.format(s.errors), 'errors', s.errors ? 'bad' : ''),
    tile(fmt.format(s.denied), 'denied (no key)', s.denied ? 'bad' : ''),
  ].join('');
}

function renderCallers(callers) {
  $('#callers').innerHTML = callers.length ? callers.map((c) => `
    <button type="button" class="mcpa-caller" data-who="${esc(c.who)}" aria-pressed="${state.who === c.who}">
      <span class="name">${esc(c.who)}</span>
      <span class="count">${fmt.format(c.calls)}</span>
      <span class="meta">${esc([clientText(c), `last ${ago(c.lastAt)}`].filter(Boolean).join(' · '))}${c.denied ? ` · <span class="badge bad">${c.denied} denied</span>` : ''}</span>
    </button>`).join('') : '<p class="muted small">Nobody yet.</p>';
}

function renderTools(byTool) {
  const max = Math.max(1, ...byTool.map((t) => t.count));
  $('#tools').innerHTML = byTool.length ? byTool.map((t) => `
    <button type="button" class="mcpa-bar" data-tool="${esc(t.name)}" aria-pressed="${state.tool === t.name}" style="--w:${Math.max(4, (t.count / max) * 100)}%">
      <code>${esc(t.name)}</code><span>${fmt.format(t.count)}</span>
    </button>`).join('') : '<p class="muted small">No calls yet.</p>';
}

function renderFilters() {
  const chip = (kind, value) => `<button type="button" class="mcpa-chip" data-clear="${kind}" aria-label="Remove filter ${esc(value)}">${esc(value)} <span aria-hidden="true">×</span></button>`;
  $('#filters').innerHTML = [state.who && chip('who', state.who), state.tool && chip('tool', state.tool)].filter(Boolean).join('');
}

function outputHtml(id) {
  const o = state.outputs.get(id);
  if (!o) return '<p class="muted small">Loading what the agent received…</p>';
  if (o.error) return `<p class="small" style="color:var(--bad)">${esc(o.error)}</p>`;
  return `<pre>${esc(o.output ?? '(nothing returned)')}</pre>${o.truncated ? '<p class="muted small">Cut off here; the agent received more.</p>' : ''}`;
}

function renderCalls(calls) {
  if (!calls.length) {
    const filtered = state.tool || state.who;
    $('#calls').innerHTML = `<p class="mcpa-empty">${filtered ? 'No calls match these filters.'
      : `No MCP requests in this period. Agents connect to <code>${esc(location.origin)}/mcp</code>.`}</p>`;
    return;
  }
  $('#calls').innerHTML = calls.map((c) => {
    const open = state.open.has(c.id);
    const status = c.status === 'ok' ? '<span class="badge ok">ok</span>' : c.status === 'denied' ? '<span class="badge bad">denied</span>' : '<span class="badge bad">error</span>';
    return `<div class="mcpa-row">
      <button type="button" data-id="${c.id}" aria-expanded="${open}">
        <span class="time" title="${esc(exact(c.at))}">${esc(ago(c.at))}</span>
        <span class="who">${esc(c.who)}${clientText(c) ? `<small>${esc(clientText(c))}</small>` : ''}</span>
        <span class="what">${c.tool ? `<code>${esc(c.tool)}</code>` : esc(LABELS[c.method] ?? c.method)}</span>
        <span class="args">${esc(c.tool ? argsText(c.args) : '')}</span>
        <span class="result">${status}${c.method === 'tools/call' ? `<small>~${fmt.format(c.tokens)} tok</small><small>${fmt.format(c.ms)} ms</small>` : ''}</span>
      </button>
      ${open ? `<div class="mcpa-out">${outputHtml(c.id)}</div>` : ''}
    </div>`;
  }).join('');
}

function render() {
  const d = state.data;
  if (!d) return;
  renderStats(d.summary);
  renderCallers(d.callers);
  renderTools(d.byTool);
  renderFilters();
  renderCalls(d.calls);
}

let timer;
async function load() {
  clearTimeout(timer);
  const params = new URLSearchParams({ days: String(state.days) });
  if (state.tool) params.set('tool', state.tool);
  if (state.who) params.set('who', state.who);
  try {
    const r = await fetch(`/api/mcp-activity?${params}`, { cache: 'no-store' });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    state.data = body;
    $('#status').className = 'mcpa-status muted small';
    $('#status').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`
      + (body.summary.lastAt ? ` · last request ${ago(body.summary.lastAt)}` : '');
    render();
  } catch (e) {
    $('#status').className = 'mcpa-status small bad';
    $('#status').textContent = `Couldn't load activity: ${e.message}`;
  }
  if (!document.hidden) timer = setTimeout(load, REFRESH_MS);
}

async function toggleCall(id) {
  if (state.open.has(id)) state.open.delete(id);
  else {
    state.open.add(id);
    if (!state.outputs.has(id)) {
      fetch(`/api/mcp-activity?id=${id}`, { cache: 'no-store' })
        .then(async (r) => { const b = await r.json(); state.outputs.set(id, r.ok ? b : { error: b.error || `HTTP ${r.status}` }); })
        .catch((e) => state.outputs.set(id, { error: e.message }))
        .finally(() => renderCalls(state.data.calls));
    }
  }
  renderCalls(state.data.calls);
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.id) return toggleCall(Number(t.dataset.id));
  if (t.dataset.who !== undefined) { state.who = state.who === t.dataset.who ? null : t.dataset.who; return load(); }
  if (t.dataset.tool !== undefined) { state.tool = state.tool === t.dataset.tool ? null : t.dataset.tool; return load(); }
  if (t.dataset.clear) { state[t.dataset.clear] = null; return load(); }
});
$('#range').addEventListener('change', (e) => { state.days = Number(e.target.value); load(); });
$('#refresh').addEventListener('click', load);
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });

load();
