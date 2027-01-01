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
svg.i { width: 16px; height: 16px; flex: none; }
svg.i.sm { width: 14px; height: 14px; }
svg.i.xs { width: 12px; height: 12px; }
.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.box { padding: 16px; }
.head { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
.head .brand { font: 700 15px var(--font-display); color: var(--foreground); }
.drop { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; text-align: center;
  border: 1.5px dashed var(--input); border-radius: calc(var(--radius) * 1.4); padding: 18px 16px; cursor: pointer; background: var(--background); transition: border-color 120ms, background 120ms; }
.drop.over { border-color: var(--primary); background: var(--accent); }
.drop input { display: none; }
.hint { font-size: 12px; color: var(--muted-foreground); }
.left { font-size: 12px; color: var(--muted-foreground); margin-top: 8px; }
.note { font-size: 12px; color: var(--body); margin-top: 8px; }
.pill { display: inline-flex; align-items: center; gap: 10px; margin-top: 12px; border: 1px solid var(--border); background: var(--card);
  border-radius: 999px; padding: 7px 14px; font-size: 14px; font-weight: 500; color: var(--foreground); box-shadow: var(--shadow-sm); }
.pill .spin { color: var(--primary); }
.pill .ok { color: var(--success); }
.jobs { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; max-height: 340px; overflow-y: auto; padding-right: 2px; }
.jobs[hidden] { display: none; }
.job { border: 1px solid var(--border); border-radius: calc(var(--radius) * 1.4); background: var(--card); padding: 10px 12px; box-shadow: var(--shadow-sm); }
.job-top { display: flex; align-items: center; gap: 10px; cursor: pointer; }
.job-top .right { display: flex; align-items: center; gap: 8px; flex: none; }
.chev { color: var(--muted-foreground); transition: transform 150ms; }
.job.open .chev { transform: rotate(180deg); }
.segs { display: grid; grid-template-columns: repeat(5, 1fr); gap: 3px; margin-top: 8px; }
.segs i { height: 4px; border-radius: 999px; background: var(--secondary); }
.segs i.done { background: var(--success); }
.segs i.active { background: var(--primary); animation: pulse 1.4s ease-in-out infinite; }
.segs i.failed { background: var(--destructive); }
.pill { cursor: pointer; }
.ico { width: 28px; height: 28px; border-radius: 999px; display: grid; place-items: center; flex: none;
  background: color-mix(in srgb, var(--primary) 10%, transparent); color: var(--primary); }
.ico.ok { background: color-mix(in srgb, var(--success) 10%, transparent); color: var(--success); }
.ico.bad { background: color-mix(in srgb, var(--destructive) 10%, transparent); color: var(--destructive); }
.ico.pop svg { animation: pop 260ms cubic-bezier(.3,1.6,.6,1); }
@keyframes pop { from { transform: scale(0.4); opacity: 0; } to { transform: scale(1); opacity: 1; } }
.who { min-width: 0; flex: 1; }
.name { font-size: 14px; font-weight: 500; color: var(--foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.headline { font-size: 12px; color: var(--muted-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.body { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
.bar { height: 6px; width: 100%; border-radius: 999px; background: var(--secondary); overflow: hidden; }
.bar > i { display: block; height: 100%; width: 40%; border-radius: 999px; background: var(--primary); animation: pulse 1.4s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 0.55; } 50% { opacity: 1; } }
.meta { display: flex; justify-content: space-between; align-items: center; margin-top: 6px; font-size: 11px; color: var(--muted-foreground); }
.meta span { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; }
.hops { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.hop { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; }
.hop .mark { width: 16px; height: 16px; display: grid; place-items: center; flex: none; margin-top: 1px; }
.hop .mark .dot { width: 6px; height: 6px; border-radius: 999px; background: var(--border); }
.hop.done .mark { color: var(--success); }
.hop.active .mark { color: var(--primary); }
.hop.failed .mark { color: var(--destructive); }
.hop .txt { min-width: 0; }
.hop .lbl { color: var(--muted-foreground); }
.hop.done .lbl, .hop.active .lbl { color: var(--foreground); }
.lk { display: inline-flex; align-items: center; gap: 4px; margin-top: 1px; font-size: 12px; font-weight: 500; color: var(--primary); cursor: pointer; }
.lk:hover { text-decoration: underline; }
.err { margin-top: 12px; font-size: 12px; color: var(--destructive); }
@media (prefers-reduced-motion: reduce) { .spin, .bar > i, .segs i.active, .ico.pop svg { animation: none; } }
`;

// lucide icons, as in the dApp (check, loader-2, alert-circle, external-link, cloud-upload).
const ICONS = {
  check: '<path d="M20 6 9 17l-5-5"/>',
  loader: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  alert: '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  cloud: '<path d="M12 13v8"/><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="m8 17 4-4 4 4"/>',
};

export function uploadWidgetHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" />
<link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=satoshi@700&display=swap" />
<style>${THEME_CSS}${WIDGET_CSS}</style>
</head><body>
<div class="card box">
  <div class="head"><span class="brand">Bosphor</span><span class="chip">Testnet</span></div>
  <label class="drop" id="drop">
    <input type="file" id="file" multiple accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,text/plain" />
    <span class="btn btn-primary" role="button">Choose files</span>
    <span class="hint">Photos, PDFs or text, up to 5 MiB each. Files on Walrus are public.</span>
  </label>
  <div class="left" id="left"></div>
  <div class="note" id="note" hidden></div>
  <button type="button" id="pill" class="pill" hidden></button>
  <div class="jobs" id="jobs"></div>
</div>
<script type="module">${appBridgeScript()}</script>
<script type="module">
const { App, applyDocumentTheme } = globalThis.McpApps;
const app = new App({ name: 'Bosphor upload', version: '1.3.0' });
const ICONS = ${JSON.stringify(ICONS)};
const MAX_BYTES = 5 * 1024 * 1024;
const FINAL = ['proven', 'failed'];
// Same five hops, in the same words, as the dApp.
const HOPS = ['Submitted on-chain', 'Delivered to Sui', 'Stored on Walrus', 'Recorded on Sui', 'Proof returned to origin'];
const $ = (id) => document.getElementById(id);
let cfg = null;
let storesLeft = null;
const jobs = [];
let polling = false;

function icon(name, cls) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'i ' + (cls || ''));
  svg.innerHTML = ICONS[name];
  return svg;
}
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

function showLeft() {
  if (storesLeft === null) return;
  $('left').textContent = storesLeft > 0
    ? storesLeft + ' free store' + (storesLeft === 1 ? '' : 's') + ' left'
    : 'You have used all your free stores. Thank you for trying Bosphor!';
  $('drop').hidden = storesLeft <= 0;
}

app.ontoolresult = (result) => {
  const s = result.structuredContent || {};
  if (s.uploadUrl) { cfg = s; storesLeft = s.storesLeft; showLeft(); }
};

function phase(job) {
  if (job.status === 'failed') return 'error';
  if (job.status === 'proven') return 'done';
  return job.uploaded ? 'crosschain' : 'uploading';
}
function headline(job) {
  switch (phase(job)) {
    case 'uploading': return 'Uploading to Bosphor';
    case 'crosschain': return 'Storing across chains';
    case 'done': return 'Stored permanently';
    default: return "Couldn't store";
  }
}

function addJob(file) {
  const job = { file, name: file.name, size: file.size, startedAt: Date.now(), finishedAt: null,
    uploaded: false, storeId: null, status: 'uploading', steps: null, error: null, lastPhase: null, open: false };
  job.card = el('div', 'job');
  $('jobs').append(job.card);
  jobs.push(job);
  render(job);
  return job;
}

function hopStates(job) {
  if (job.steps) return job.steps.map((s) => s.state);
  if (job.status === 'failed') return ['failed', 'pending', 'pending', 'pending', 'pending'];
  return ['active', 'pending', 'pending', 'pending', 'pending'];
}

function activeLabel(job) {
  const states = hopStates(job);
  const i = states.findIndex((st) => st === 'active' || st === 'failed');
  return i >= 0 ? HOPS[i] : HOPS[HOPS.length - 1];
}

function subText(job) {
  const p = phase(job);
  const elapsed = fmtElapsed((job.finishedAt || Date.now()) - job.startedAt);
  if (p === 'uploading') return 'Uploading · ' + fmtBytes(job.size);
  if (p === 'crosschain') return activeLabel(job) + ' · ' + elapsed;
  if (p === 'done') return 'Stored permanently · ' + elapsed;
  return job.error || "Couldn't store. Nothing was charged.";
}

function linkChip(link, short) {
  const a = el('span', 'lk', short || link.label);
  a.setAttribute('role', 'link');
  a.tabIndex = 0;
  a.appendChild(icon('external', 'xs'));
  a.onclick = (e) => { e.stopPropagation(); app.openLink({ url: link.url }); };
  return a;
}

// One compact row per file; the hop list opens on click so a batch of ten
// keeps the chat short.
function render(job) {
  const p = phase(job);
  const card = job.card;
  card.className = 'job' + (job.open ? ' open' : '');
  card.replaceChildren();
  const top = el('div', 'job-top');
  top.setAttribute('role', 'button');
  top.tabIndex = 0;
  top.setAttribute('aria-expanded', String(!!job.open));
  top.onclick = () => { job.open = !job.open; render(job); };
  const ico = el('span', 'ico' + (p === 'done' ? ' ok' : p === 'error' ? ' bad' : ''));
  if (p !== job.lastPhase && p === 'done') ico.classList.add('pop');
  job.lastPhase = p;
  ico.appendChild(p === 'done' ? icon('check', 'sm') : p === 'error' ? icon('alert', 'sm') : icon('loader', 'sm spin'));
  const who = el('div', 'who');
  job.subEl = el('div', 'headline', subText(job));
  if (p === 'error') job.subEl.style.color = 'var(--destructive)';
  who.append(el('div', 'name', job.name), job.subEl);
  const right = el('div', 'right');
  const walrus = job.steps && job.steps.find((st) => st.key === 'stored_walrus' && st.link);
  if (p === 'done' && walrus) right.appendChild(linkChip(walrus.link, 'Walruscan'));
  if (p !== 'error') right.appendChild(icon('chevron', 'sm chev'));
  top.append(ico, who, right);
  card.append(top);
  if (p === 'error') { updatePill(); return; }

  const states = p === 'uploading' ? ['active', 'pending', 'pending', 'pending', 'pending'] : hopStates(job);
  const segs = el('div', 'segs');
  states.forEach((st) => segs.appendChild(el('i', st)));
  card.append(segs);

  if (job.open && p !== 'uploading') {
    const body = el('div', 'body');
    const list = el('ol', 'hops');
    HOPS.forEach((label, i) => {
      const st = states[i] || 'pending';
      const li = el('li', 'hop ' + st);
      const mark = el('span', 'mark');
      mark.appendChild(st === 'done' ? icon('check', 'sm') : st === 'active' ? icon('loader', 'sm spin') : st === 'failed' ? icon('alert', 'sm') : el('span', 'dot'));
      const txt = el('div', 'txt');
      txt.appendChild(el('div', 'lbl', label));
      const link = job.steps && job.steps[i] && job.steps[i].link;
      if (link) txt.appendChild(linkChip(link));
      li.append(mark, txt);
      list.appendChild(li);
    });
    body.appendChild(list);
    if (p === 'crosschain') {
      const meta = el('div', 'meta');
      const live = el('span');
      live.append(icon('cloud', 'xs'), document.createTextNode('Live cross-chain transfer'));
      meta.append(live, el('span', '', fmtElapsed(Date.now() - job.startedAt)));
      body.appendChild(meta);
    }
    card.append(body);
  }
  updatePill();
}

function updatePill() {
  const pill = $('pill');
  if (!jobs.length) return;
  const active = jobs.filter((j) => !FINAL.includes(j.status)).length;
  pill.hidden = false;
  const stored = jobs.filter((j) => j.status === 'proven').length;
  pill.setAttribute('aria-expanded', String(!$('jobs').hidden));
  pill.replaceChildren(
    active > 0 ? icon('loader', 'spin') : icon('check', 'ok'),
    document.createTextNode(active > 0 ? 'Storing ' + active + ' file' + (active > 1 ? 's' : '') + ' · ' + stored + ' done' : stored + ' of ' + jobs.length + ' stored'),
    icon('chevron', 'sm chev'),
  );
  pill.querySelector('.chev').style.transform = $('jobs').hidden ? 'rotate(180deg)' : '';
}

function settle(job, status, error) {
  job.status = status;
  if (error) job.error = error;
  if (FINAL.includes(status) && !job.finishedAt) job.finishedAt = Date.now();
  render(job);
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
    const job = addJob(file);
    if (file.size > MAX_BYTES) { settle(job, 'failed', 'Larger than 5 MiB, so it was not uploaded. Nothing was charged.'); continue; }
    batch.push({ file, job });
  }
  const uploaded = await Promise.all(batch.map(async ({ file, job }) => {
    try {
      const res = await fetch(cfg.uploadUrl + '?filename=' + encodeURIComponent(file.name), { method: 'PUT', body: file });
      if (!res.ok) throw new Error((await res.text()) || 'Upload failed');
      job.uploaded = true;
      job.status = 'reserved';
      render(job);
      return { job, uploadId: (await res.json()).uploadId };
    } catch (e) {
      settle(job, 'failed', e && e.message ? e.message : 'Upload failed');
      return null;
    }
  }));
  const ok = uploaded.filter(Boolean);
  if (!ok.length) return;
  const byUpload = new Map(ok.map((u) => [u.uploadId, u.job]));
  try {
    const out = await app.callServerTool({ name: 'store_uploaded_files', arguments: { uploadIds: ok.map((u) => u.uploadId) } });
    const s = out.structuredContent || {};
    if (typeof s.storesLeft === 'number') { storesLeft = s.storesLeft; showLeft(); }
    for (const r of s.stores || []) {
      const job = byUpload.get(r.uploadId);
      if (!job) continue;
      job.storeId = r.id ?? null;
      job.steps = r.progress || null;
      settle(job, r.status || 'failed', r.error);
    }
  } catch (e) {
    for (const u of ok) settle(u.job, 'failed', "Couldn't start the store. Nothing was charged.");
  }
  poll();
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    for (;;) {
      const open = jobs.filter((j) => j.storeId && !FINAL.includes(j.status));
      if (!open.length) break;
      await new Promise((r) => setTimeout(r, 4000));
      for (const job of open) {
        try {
          const out = await app.callServerTool({ name: 'store_status', arguments: { id: String(job.storeId) } });
          const s = out.structuredContent || {};
          if (s.progress) job.steps = s.progress;
          if (s.status) settle(job, s.status, s.error);
        } catch (e) { /* keep polling; the next tick retries */ }
      }
    }
    // Tell the assistant quietly what happened (model context), instead of
    // posting a chat message in the user's name. It uses this when the user
    // asks about the files; the picker itself already shows the result.
    const settled = jobs.filter((j) => j.storeId && FINAL.includes(j.status));
    if (settled.length) {
      await app.updateModelContext({
        content: [{ type: 'text', text: 'Files stored from the Bosphor picker: ' +
          settled.map((j) => j.name + ' (store #' + j.storeId + ', ' + (j.status === 'proven' ? 'stored on Walrus' : 'not stored') + ')').join('; ') +
          '. Use store_status with a store id for explorer links.' }],
        structuredContent: { stores: settled.map((j) => ({ id: j.storeId, filename: j.name, status: j.status })) },
      }).catch(() => {});
    }
  } finally {
    polling = false;
  }
}

setInterval(() => jobs.forEach((j) => { if (j.subEl && !j.finishedAt && phase(j) === 'crosschain') j.subEl.textContent = subText(j); }), 1000);
$('pill').addEventListener('click', () => { $('jobs').hidden = !$('jobs').hidden; updatePill(); });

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
