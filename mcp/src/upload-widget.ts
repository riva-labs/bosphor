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
export const UPLOAD_WIDGET_URI = 'ui://bosphor/upload.html';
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

const WIDGET_CSS = `
body { background: transparent; padding: 4px; }
.box { padding: 16px; }
.drop { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; text-align: center;
  border: 1.5px dashed var(--input); border-radius: var(--radius); padding: 24px 16px; cursor: pointer; background: var(--background); }
.drop.over { border-color: var(--primary); background: #eef4f9; }
.drop input { display: none; }
.hint { font-size: 13px; color: var(--muted-foreground); }
.row { display: flex; align-items: center; gap: 10px; }
.steps { list-style: none; margin: 12px 0 0; padding: 0; display: grid; gap: 6px; font-size: 14px; }
.steps li { display: flex; gap: 8px; align-items: center; }
.dot { width: 8px; height: 8px; border-radius: 999px; background: var(--input); flex: none; }
.dot.active { background: var(--warning); }
.dot.done { background: var(--success); }
.dot.failed { background: var(--destructive); }
.err { color: var(--destructive); font-size: 14px; margin-top: 8px; }
.file { font-family: var(--font-mono); font-size: 13px; color: var(--foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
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
  <div class="row" style="justify-content: space-between; margin-bottom: 12px;">
    <h2>Store a file on Walrus</h2><span class="chip">Testnet</span>
  </div>
  <label class="drop" id="drop">
    <input type="file" id="file" accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,text/plain" />
    <span class="btn btn-primary" role="button">Choose a file</span>
    <span class="hint">Photo, PDF or text, up to 5 MiB. Files on Walrus are public.</span>
  </label>
  <div id="progress" hidden>
    <div class="row"><span class="file" id="fname"></span></div>
    <ul class="steps">
      <li><span class="dot" data-step="upload"></span>Upload to Bosphor</li>
      <li><span class="dot" data-step="pay"></span>Pay on Sepolia and send over LayerZero</li>
      <li><span class="dot" data-step="walrus"></span>Store on Walrus and prove it back</li>
    </ul>
    <div class="err" id="err" hidden></div>
  </div>
</div>
<script type="module">${appBridgeScript()}</script>
<script type="module">
const { App } = globalThis.McpApps;
const app = new App({ name: 'Bosphor upload', version: '1.0.0' });
let slot = null;
const $ = (id) => document.getElementById(id);
const mark = (step, state) => { const d = document.querySelector('[data-step="' + step + '"]'); d.className = 'dot ' + state; };
const fail = (msg) => { const e = $('err'); e.textContent = msg; e.hidden = false; };

app.ontoolresult = (result) => { slot = result.structuredContent || null; };

async function handle(file) {
  if (!file) return;
  if (!slot || !slot.uploadUrl) return fail('The upload link is not ready. Ask the assistant to open the uploader again.');
  $('drop').hidden = true; $('progress').hidden = false; $('fname').textContent = file.name;
  mark('upload', 'active');
  try {
    const res = await fetch(slot.uploadUrl + '?filename=' + encodeURIComponent(file.name), { method: 'PUT', body: file });
    if (!res.ok) throw new Error((await res.text()) || ('upload failed: HTTP ' + res.status));
    mark('upload', 'done'); mark('pay', 'active');
    const out = await app.callServerTool({ name: 'store_uploaded_file', arguments: { uploadId: slot.uploadId } });
    if (out.isError) throw new Error(out.content && out.content[0] && out.content[0].text || 'The store failed.');
    const s = out.structuredContent || {};
    if (s.status === 'failed') throw new Error(s.error || 'The store failed.');
    mark('pay', 'done'); mark('walrus', s.status === 'proven' ? 'done' : 'active');
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text: 'I uploaded ' + file.name + '. Its Bosphor store id is ' + s.id + '. Follow its status and tell me when the proof is back.' }] });
  } catch (e) {
    document.querySelectorAll('.dot.active').forEach((d) => d.className = 'dot failed');
    fail(e && e.message ? e.message : String(e));
  }
}

$('file').addEventListener('change', (e) => handle(e.target.files[0]));
const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); handle(e.dataTransfer.files[0]); });
await app.connect();
app.setupSizeChangedNotifications?.();
</script>
</body></html>`;
}
