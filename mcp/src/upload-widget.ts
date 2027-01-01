import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { THEME_CSS } from './pages.ts';

/**
 * The in-chat file picker, an MCP Apps view (`text/html;profile=mcp-app`).
 * Hosts render it in a sandboxed iframe with no network except the origins we
 * declare, so everything is inlined: the ext-apps `App` bridge (bundled with its
 * dependencies) and the dApp theme. The picked file goes straight to the
 * connector's upload slot; the model never sees the bytes.
 */
/** The first, unversioned URI. Still served (with the current picker) for hosts that cached it. */
export const LEGACY_UPLOAD_WIDGET_URI = 'ui://bosphor/upload.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';

let bridgeCache: string | null = null;

/** The ext-apps bundle with its ESM export clause turned into a global. */
function appBridgeScript(): string {
  if (bridgeCache) return bridgeCache;
  // The package exports map has no ./package.json; resolve the app-with-deps
  // entry itself (a self-contained ESM bundle).
  const require = createRequire(import.meta.url);
  const src = readFileSync(require.resolve('@modelcontextprotocol/ext-apps/app-with-deps'), 'utf8');
  const m = /export\s*\{([^}]*)\};?\s*(\/\/#.*)?\s*$/.exec(src);
  if (!m) throw new Error('unexpected ext-apps bundle layout: no trailing export clause');
  const entries = m[1]!
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [local, , exported] = s.split(/\s+/);
      return `${JSON.stringify(exported ?? local)}: ${local}`;
    });
  bridgeCache = `${src.slice(0, m.index)}\nglobalThis.McpApps = { ${entries.join(', ')} };`;
  return bridgeCache;
}

// Dark tokens for hosts in dark mode (Claude, ChatGPT): a deep navy ground and
// the same blue accent lifted for contrast. The host's theme wins via
// data-theme; the media query covers hosts that do not send one.
const DARK_TOKENS = `
  color-scheme: dark;
  --background: #12151c;
  --card: #1a1e27;
  --foreground: #eceef3;
  --body: #b3b7c3;
  --muted-foreground: #8b90a0;
  --secondary: #242a36;
  --accent: #222733;
  --primary: #5d9ad0;
  --primary-foreground: #ffffff;
  --success: #5fb38f;
  --warning: #c9ab5e;
  --destructive: #d9756f;
  --border: #2b3140;
  --input: #3a4152;
`;

const WIDGET_CSS = `
:root[data-theme="dark"] {${DARK_TOKENS}}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {${DARK_TOKENS}} }
body { background: transparent; padding: 4px; }
.box { padding: 16px; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
.drop { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; text-align: center;
  border: 1.5px dashed var(--input); border-radius: var(--radius); padding: 18px 16px; cursor: pointer; background: var(--background); transition: border-color 120ms, background 120ms; }
.drop.over { border-color: var(--primary); background: var(--accent); }
.drop input { display: none; }
.hint { font-size: 13px; color: var(--muted-foreground); }
.left { font-size: 13px; color: var(--muted-foreground); margin-top: 8px; }
.note { font-size: 13px; color: var(--body); margin-top: 10px; }
.batch { margin-top: 14px; }
.batch-row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 13px; }
.batch-row b { color: var(--foreground); font-weight: 600; }
.bar { height: 6px; border-radius: 999px; background: var(--secondary); overflow: hidden; margin-top: 6px; }
.bar > i { display: block; height: 100%; width: 0; background: var(--success); border-radius: 999px; transition: width 400ms ease; }
.files { list-style: none; margin: 12px 0 0; padding: 0; display: grid; gap: 8px; }
.fc { border: 1px solid var(--border); border-radius: calc(var(--radius) * 1.2); background: var(--card); padding: 12px; }
.fc-top { display: grid; grid-template-columns: 40px minmax(0, 1fr) auto; gap: 10px; align-items: center; }
.thumb { width: 40px; height: 40px; border-radius: 8px; background: var(--secondary); overflow: hidden; display: grid; place-items: center;
  font: 600 10px var(--font-mono); color: var(--muted-foreground); text-transform: uppercase; }
.thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.meta { min-width: 0; }
.name { font-size: 14px; font-weight: 600; color: var(--foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub { font: 12px var(--font-mono); color: var(--muted-foreground); margin-top: 2px; }
.badge { font-size: 12px; font-weight: 600; border-radius: 999px; padding: 3px 10px; white-space: nowrap; border: 1px solid var(--border); color: var(--muted-foreground); background: var(--secondary); }
.badge.run { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 35%, transparent); background: color-mix(in srgb, var(--warning) 10%, transparent); }
.badge.ok { color: var(--success); border-color: color-mix(in srgb, var(--success) 35%, transparent); background: color-mix(in srgb, var(--success) 10%, transparent); }
.badge.bad { color: var(--destructive); border-color: color-mix(in srgb, var(--destructive) 35%, transparent); background: color-mix(in srgb, var(--destructive) 10%, transparent); }
.steps { list-style: none; margin: 14px 0 0; padding: 0; display: grid; grid-template-columns: repeat(5, 1fr); }
.st { position: relative; display: flex; flex-direction: column; align-items: center; gap: 6px; text-align: center; }
.st::before { content: ""; position: absolute; top: 9px; right: 50%; width: 100%; height: 2px; background: var(--border); z-index: 0; }
.st:first-child::before { display: none; }
.st.done::before, .st.active::before, .st.failed::before { background: var(--success); }
.node { position: relative; z-index: 1; width: 20px; height: 20px; border-radius: 999px; display: grid; place-items: center;
  border: 2px solid var(--input); background: var(--card); color: #fff; font-size: 11px; font-weight: 700; line-height: 1; }
.st.done .node { background: var(--success); border-color: var(--success); }
.st.active .node { border-color: var(--warning); }
.st.active .node::after { content: ""; width: 8px; height: 8px; border-radius: 999px; background: var(--warning); animation: pulse 1.2s ease-in-out infinite; }
.st.failed .node { background: var(--destructive); border-color: var(--destructive); }
.lbl { font-size: 11px; line-height: 1.25; color: var(--muted-foreground); }
.st.done .lbl, .st.active .lbl { color: var(--foreground); }
.st.active .lbl { font-weight: 600; }
@keyframes pulse { 0%, 100% { transform: scale(0.7); opacity: 0.6; } 50% { transform: scale(1); opacity: 1; } }
.links { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
.links:empty { display: none; }
.lk { font-size: 12px; font-weight: 500; color: var(--primary); border: 1px solid var(--border); background: var(--background); border-radius: 999px; padding: 3px 10px; cursor: pointer; }
.lk:hover { border-color: var(--primary); }
.err { font-size: 13px; color: var(--destructive); margin-top: 10px; }
.err:empty { display: none; }
@media (prefers-reduced-motion: reduce) { .st.active .node::after { animation: none; } .bar > i { transition: none; } }
`;

export function uploadWidgetHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" />
<link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=satoshi@700&display=swap" />
<style>${THEME_CSS}${WIDGET_CSS}</style>
</head><body>
<div class="card box">
  <div class="head"><h2>Store files on Walrus</h2><span class="chip">Testnet</span></div>
  <label class="drop" id="drop">
    <input type="file" id="file" multiple accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,text/plain" />
    <span class="btn btn-primary" role="button">Choose files</span>
    <span class="hint">Photos, PDFs or text, up to 5 MiB each. Files on Walrus are public.</span>
  </label>
  <div class="left" id="left"></div>
  <div class="note" id="note" hidden></div>
  <div class="batch" id="batch" hidden>
    <div class="batch-row"><span><b id="batch-count">0 of 0</b> stored</span><span class="hint">About 1 to 3 minutes per file</span></div>
    <div class="bar"><i id="batch-bar"></i></div>
  </div>
  <ul class="files" id="files"></ul>
</div>
<script type="module">${appBridgeScript()}</script>
<script type="module">
const { App, applyDocumentTheme } = globalThis.McpApps;
const app = new App({ name: 'Bosphor upload', version: '1.2.0' });
const MAX_BYTES = 5 * 1024 * 1024;
const FINAL = ['proven', 'failed'];
const STEP_LABELS = ['Upload', 'Pay on Sepolia', 'LayerZero to Sui', 'Stored on Walrus', 'Proof back'];
const $ = (id) => document.getElementById(id);
let cfg = null;
let storesLeft = null;
const rows = [];
let polling = false;

function showLeft() {
  if (storesLeft === null) return;
  $('left').textContent = storesLeft > 0
    ? storesLeft + ' free store' + (storesLeft === 1 ? '' : 's') + ' left'
    : 'You have used all your free stores. Thank you for trying Bosphor!';
  $('drop').hidden = storesLeft <= 0;
}

function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KiB';
  return (n / 1048576).toFixed(1) + ' MiB';
}
function fmtTime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

app.ontoolresult = (result) => {
  const s = result.structuredContent || {};
  if (s.uploadUrl) { cfg = s; storesLeft = s.storesLeft; showLeft(); }
};

function ext(name) {
  return (name.includes('.') ? name.split('.').pop() : 'file').slice(0, 4);
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function addRow(file) {
  const li = el('li', 'fc');
  const row = { li, file, name: file.name, size: file.size, startedAt: Date.now(), finishedAt: null,
    uploaded: false, storeId: null, status: 'uploading', steps: null, error: null, announced: false };
  const top = el('div', 'fc-top');
  const thumb = el('div', 'thumb');
  if (file.type && file.type.indexOf('image/') === 0) {
    const img = el('img');
    img.alt = '';
    img.onerror = () => { img.remove(); thumb.textContent = ext(file.name); };
    img.src = URL.createObjectURL(file);
    thumb.appendChild(img);
  } else {
    thumb.textContent = ext(file.name);
  }
  const meta = el('div', 'meta');
  meta.appendChild(el('div', 'name', file.name));
  row.sub = el('div', 'sub');
  meta.appendChild(row.sub);
  row.badge = el('span', 'badge');
  top.append(thumb, meta, row.badge);
  row.stepsEl = el('ol', 'steps');
  row.linksEl = el('div', 'links');
  row.errEl = el('div', 'err');
  li.append(top, row.stepsEl, row.linksEl, row.errEl);
  $('files').append(li);
  rows.push(row);
  render(row);
  return row;
}

function stepStates(row) {
  const upload = row.status === 'failed' && !row.uploaded ? 'failed' : row.uploaded ? 'done' : 'active';
  if (!row.uploaded) return [upload, 'pending', 'pending', 'pending', 'pending'];
  if (row.steps) return ['done'].concat(row.steps.map((s) => s.state));
  if (row.status === 'failed') return ['done', 'failed', 'pending', 'pending', 'pending'];
  return ['done', 'active', 'pending', 'pending', 'pending'];
}

function render(row) {
  const states = stepStates(row);
  row.stepsEl.replaceChildren(...STEP_LABELS.map((label, i) => {
    const st = el('li', 'st ' + states[i]);
    st.appendChild(el('span', 'node', states[i] === 'done' ? '✓' : states[i] === 'failed' ? '!' : ''));
    st.appendChild(el('span', 'lbl', label));
    return st;
  }));
  const end = row.finishedAt || Date.now();
  row.sub.textContent = fmtSize(row.size) + ' · ' + fmtTime(end - row.startedAt);
  const bad = row.status === 'failed';
  const ok = row.status === 'proven';
  row.badge.className = 'badge ' + (ok ? 'ok' : bad ? 'bad' : 'run');
  row.badge.textContent = ok ? 'Stored' : bad ? 'Not stored' : row.uploaded ? 'Storing' : 'Uploading';
  const seen = new Set();
  row.linksEl.replaceChildren(...(row.steps || []).filter((s) => s.link && !seen.has(s.link.url) && seen.add(s.link.url)).map((s) => {
    const a = el('span', 'lk', s.link.label + ' ↗');
    a.setAttribute('role', 'link');
    a.tabIndex = 0;
    a.onclick = () => app.openLink({ url: s.link.url });
    return a;
  }));
  row.errEl.textContent = bad && row.error ? row.error : '';
  updateBatch();
}

function updateBatch() {
  if (!rows.length) return;
  $('batch').hidden = false;
  const stored = rows.filter((r) => r.status === 'proven').length;
  $('batch-count').textContent = stored + ' of ' + rows.length;
  $('batch-bar').style.width = (rows.length ? Math.round((stored / rows.length) * 100) : 0) + '%';
}

function finish(row, status, error) {
  row.status = status;
  if (error) row.error = error;
  if (FINAL.includes(status) && !row.finishedAt) row.finishedAt = Date.now();
  render(row);
}

async function handle(fileList) {
  if (!cfg) return;
  $('note').hidden = true;
  let files = Array.from(fileList || []);
  if (!files.length) return;
  const room = Math.min(cfg.maxFiles || 10, storesLeft ?? 0);
  if (files.length > room) {
    $('note').textContent = 'You picked ' + files.length + ' files; the first ' + room + ' will be stored (' + storesLeft + ' free stores left).';
    $('note').hidden = false;
    files = files.slice(0, room);
  }
  const batch = [];
  for (const file of files) {
    const row = addRow(file);
    if (file.size > MAX_BYTES) { finish(row, 'failed', 'Larger than 5 MiB, so it was not uploaded. Nothing was charged.'); continue; }
    batch.push({ file, row });
  }
  const uploaded = await Promise.all(batch.map(async ({ file, row }) => {
    try {
      const res = await fetch(cfg.uploadUrl + '?filename=' + encodeURIComponent(file.name), { method: 'PUT', body: file });
      if (!res.ok) throw new Error((await res.text()) || 'Upload failed');
      row.uploaded = true;
      row.status = 'reserved';
      render(row);
      return { row, uploadId: (await res.json()).uploadId };
    } catch (e) {
      finish(row, 'failed', e && e.message ? e.message : 'Upload failed');
      return null;
    }
  }));
  const ok = uploaded.filter(Boolean);
  if (!ok.length) return;
  const byUpload = new Map(ok.map((u) => [u.uploadId, u.row]));
  try {
    const out = await app.callServerTool({ name: 'store_uploaded_files', arguments: { uploadIds: ok.map((u) => u.uploadId) } });
    const s = out.structuredContent || {};
    if (typeof s.storesLeft === 'number') { storesLeft = s.storesLeft; showLeft(); }
    for (const r of s.stores || []) {
      const row = byUpload.get(r.uploadId);
      if (!row) continue;
      row.storeId = r.id ?? null;
      row.steps = r.progress || null;
      finish(row, r.status || 'failed', r.error);
    }
  } catch (e) {
    for (const u of ok) finish(u.row, 'failed', 'Could not start the store. Nothing was charged.');
  }
  poll();
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    for (;;) {
      const open = rows.filter((r) => r.storeId && !FINAL.includes(r.status));
      if (!open.length) break;
      await new Promise((r) => setTimeout(r, 5000));
      for (const row of open) {
        try {
          const out = await app.callServerTool({ name: 'store_status', arguments: { id: String(row.storeId) } });
          const s = out.structuredContent || {};
          if (s.progress) row.steps = s.progress;
          if (s.status) finish(row, s.status, s.error);
        } catch (e) { /* keep polling; the next tick retries */ }
      }
    }
    const done = rows.filter((r) => r.storeId && FINAL.includes(r.status) && !r.announced);
    if (done.length) {
      done.forEach((r) => (r.announced = true));
      const text = 'Bosphor finished ' + done.length + ' file' + (done.length === 1 ? '' : 's') + ': ' +
        done.map((r) => r.name + ' (store #' + r.storeId + ', ' + (r.status === 'proven' ? 'stored' : 'not stored') + ')').join(', ') +
        '. Summarize the result for me with the explorer links from store_status.';
      await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }).catch(() => {});
    }
  } finally {
    polling = false;
  }
}

setInterval(() => rows.filter((r) => !r.finishedAt).forEach((r) => { r.sub.textContent = fmtSize(r.size) + ' · ' + fmtTime(Date.now() - r.startedAt); }), 1000);

$('file').addEventListener('change', (e) => { handle(e.target.files); e.target.value = ''; });
const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); handle(e.dataTransfer.files); });
app.onhostcontextchanged = (ctx) => { if (ctx && ctx.theme) applyDocumentTheme(ctx.theme); };
await app.connect();
const hostTheme = app.getHostContext()?.theme;
if (hostTheme) applyDocumentTheme(hostTheme);
app.setupSizeChangedNotifications?.();
</script>
</body></html>`;
}

let uriCache: string | null = null;

/**
 * The picker's resource URI, versioned by a hash of its HTML. Hosts cache a UI
 * resource by URI, so an unchanged URI kept showing an old picker after a
 * deploy; a new URI per version makes every host fetch the current one.
 */
export function uploadWidgetUri(): string {
  if (!uriCache) {
    const hash = createHash('sha256').update(uploadWidgetHtml()).digest('hex').slice(0, 12);
    uriCache = `ui://bosphor/upload-${hash}.html`;
  }
  return uriCache;
}
