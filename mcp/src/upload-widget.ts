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
.left { font-size: 13px; color: var(--muted-foreground); }
.drop { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; text-align: center;
  border: 1.5px dashed var(--input); border-radius: var(--radius); padding: 20px 16px; cursor: pointer; background: var(--background); }
.drop.over { border-color: var(--primary); background: var(--accent); }
.drop input { display: none; }
.hint { font-size: 13px; color: var(--muted-foreground); }
.note { font-size: 13px; color: var(--body); margin-top: 10px; }
.files { list-style: none; margin: 12px 0 0; padding: 0; display: grid; gap: 6px; }
.files li { display: grid; grid-template-columns: 8px minmax(0, 1fr) auto; align-items: center; gap: 10px;
  padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); }
.dot { width: 8px; height: 8px; border-radius: 999px; background: var(--input); }
.dot.active { background: var(--warning); }
.dot.done { background: var(--success); }
.dot.failed { background: var(--destructive); }
.name { font-family: var(--font-mono); font-size: 13px; color: var(--foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.state { font-size: 13px; color: var(--muted-foreground); white-space: nowrap; }
.state a { cursor: pointer; }
.state.err { color: var(--destructive); white-space: normal; text-align: right; }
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
  <div class="left" id="left" style="margin-top: 8px;"></div>
  <div class="note" id="note" hidden></div>
  <ul class="files" id="files"></ul>
</div>
<script type="module">${appBridgeScript()}</script>
<script type="module">
const { App, applyDocumentTheme } = globalThis.McpApps;
const app = new App({ name: 'Bosphor upload', version: '1.1.0' });
const MAX_BYTES = 5 * 1024 * 1024;
const FINAL = ['proven', 'failed'];
const LABEL = {
  uploading: 'Uploading', reserved: 'Queued', funding: 'Paying on Sepolia', submitting: 'Paying on Sepolia',
  submitted: 'Sending to Sui', uploaded: 'Storing on Walrus', proven: 'Stored on Walrus', failed: 'Not stored',
};
const $ = (id) => document.getElementById(id);
let cfg = null;
let storesLeft = null;
const rows = [];
let polling = false;

function showLeft() {
  if (storesLeft === null) return;
  $('left').textContent = storesLeft > 0 ? storesLeft + ' free store' + (storesLeft === 1 ? '' : 's') + ' left' : 'You have used all your free stores. Thank you for trying Bosphor!';
  $('drop').hidden = storesLeft <= 0;
}

app.ontoolresult = (result) => {
  const s = result.structuredContent || {};
  if (s.uploadUrl) { cfg = s; storesLeft = s.storesLeft; showLeft(); }
};

function addRow(name) {
  const li = document.createElement('li');
  li.innerHTML = '<span class="dot active"></span><span class="name"></span><span class="state"></span>';
  li.querySelector('.name').textContent = name;
  $('files').prepend(li);
  const row = { li, name, status: 'uploading', storeId: null, announced: false };
  rows.push(row);
  render(row);
  return row;
}

function render(row, detail) {
  const dot = row.li.querySelector('.dot');
  const state = row.li.querySelector('.state');
  dot.className = 'dot ' + (row.status === 'proven' ? 'done' : row.status === 'failed' ? 'failed' : 'active');
  state.className = 'state' + (row.status === 'failed' ? ' err' : '');
  state.textContent = '';
  if (row.status === 'proven' && row.walrusUrl) {
    const a = document.createElement('a');
    a.textContent = 'Stored on Walrus';
    a.onclick = () => app.openLink({ url: row.walrusUrl });
    state.appendChild(a);
  } else {
    state.textContent = row.status === 'failed' && detail ? detail : (LABEL[row.status] || row.status);
  }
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
    const row = addRow(file.name);
    if (file.size > MAX_BYTES) { row.status = 'failed'; render(row, 'Larger than 5 MiB'); continue; }
    batch.push({ file, row });
  }
  const uploaded = await Promise.all(batch.map(async ({ file, row }) => {
    try {
      const res = await fetch(cfg.uploadUrl + '?filename=' + encodeURIComponent(file.name), { method: 'PUT', body: file });
      if (!res.ok) throw new Error(await res.text() || 'Upload failed');
      return { row, uploadId: (await res.json()).uploadId };
    } catch (e) {
      row.status = 'failed'; render(row, e && e.message ? e.message : 'Upload failed');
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
      row.status = r.status || 'failed';
      render(row, r.error);
    }
  } catch (e) {
    for (const u of ok) { u.row.status = 'failed'; render(u.row, 'Could not start the store'); }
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
      await new Promise((r) => setTimeout(r, 8000));
      for (const row of open) {
        try {
          const out = await app.callServerTool({ name: 'store_status', arguments: { id: String(row.storeId) } });
          const s = out.structuredContent || {};
          if (s.status) { row.status = s.status; row.walrusUrl = s.walrusUrl; render(row, s.error); }
        } catch (e) { /* keep polling; the next tick retries */ }
      }
    }
    const done = rows.filter((r) => r.storeId && FINAL.includes(r.status) && !r.announced);
    if (done.length) {
      done.forEach((r) => (r.announced = true));
      const stored = done.filter((r) => r.status === 'proven');
      const text = 'Bosphor finished ' + done.length + ' file' + (done.length === 1 ? '' : 's') + ': ' +
        done.map((r) => r.name + ' (store #' + r.storeId + ', ' + (r.status === 'proven' ? 'stored' : 'not stored') + ')').join(', ') +
        '. Summarize the result for me with the explorer links from store_status.';
      if (stored.length || done.length) await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }).catch(() => {});
    }
  } finally {
    polling = false;
  }
}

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
