/**
 * Server-rendered pages (landing, consent, messages) in the Bosphor dApp design
 * system: warm off-white ground, one blue accent, Satoshi headings, Instrument
 * Sans body, JetBrains Mono for data. Light only, like the dApp.
 */

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Design tokens and base styles shared by the pages and the upload widget. */
export const THEME_CSS = `
:root {
  color-scheme: light;
  --background: #f7f6f3;
  --card: #ffffff;
  --foreground: #1a1c24;
  --body: #5c5f6e;
  --muted-foreground: #8a8d98;
  --secondary: #ededf0;
  --accent: #f0eeea;
  --primary: #3a7aaf;
  --primary-foreground: #ffffff;
  --success: #3d8b6b;
  --warning: #9e8540;
  --destructive: #a84d4a;
  --border: #e5e3de;
  --input: #dcdad4;
  --radius: 0.625rem;
  --shadow-sm: 0 1px 2px -1px rgb(0 0 0 / 0.05), 0 2px 4px -1px rgb(0 0 0 / 0.05);
  --font-sans: "Instrument Sans", ui-sans-serif, system-ui, sans-serif;
  --font-display: "Satoshi", "Instrument Sans", ui-sans-serif, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, monospace;
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  background: var(--background);
  color: var(--body);
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
h1, h2, h3 { color: var(--foreground); font-family: var(--font-display); letter-spacing: -0.01em; margin: 0; }
h1 { font-size: 28px; font-weight: 700; line-height: 1.2; }
h2 { font-size: 17px; font-weight: 700; }
a { color: var(--primary); text-decoration: none; }
a:hover { text-decoration: underline; }
a:focus-visible, button:focus-visible, [role="tab"]:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
code, .mono { font-family: var(--font-mono); font-size: 13px; }
.eyebrow { font-family: var(--font-mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.16em; color: var(--muted-foreground); }
.card { background: var(--card); border: 1px solid var(--border); border-radius: calc(var(--radius) * 1.4); box-shadow: var(--shadow-sm); }
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  height: 40px; padding: 0 18px; border-radius: var(--radius); border: 1px solid transparent;
  font: 600 14px var(--font-sans); cursor: pointer; transition: background 120ms, border-color 120ms;
}
.btn-primary { background: var(--primary); color: var(--primary-foreground); }
.btn-primary:hover { background: #336d9d; }
.btn-outline { background: var(--card); color: var(--foreground); border-color: var(--input); }
.btn-outline:hover { background: var(--accent); }
.chip { display: inline-block; border: 1px solid var(--border); background: var(--secondary); color: var(--muted-foreground); border-radius: 999px; padding: 2px 8px; font-size: 12px; font-weight: 500; }
`;

const HEAD_ASSETS = `
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" />
<link rel="preconnect" href="https://api.fontshare.com" />
<link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=satoshi@900,700,500&display=swap" />
<link rel="icon" href="/brand/mark-96.png" />`;

const PAGE_CSS = `
.topbar { background: var(--card); border-bottom: 1px solid var(--border); }
.topbar-inner { max-width: 760px; margin: 0 auto; padding: 12px 16px; display: flex; align-items: center; gap: 8px; }
.brand { display: flex; align-items: center; gap: 8px; color: var(--foreground); font: 700 16px var(--font-display); }
.brand img { width: 24px; height: 24px; }
.topbar .spacer { flex: 1; }
main { max-width: 760px; margin: 0 auto; padding: 40px 16px 64px; }
.stack > * + * { margin-top: 16px; }
.lede { font-size: 16px; max-width: 60ch; }
.url-row { display: flex; gap: 8px; align-items: stretch; flex-wrap: wrap; }
.url-box { flex: 1 1 280px; min-width: 0; display: flex; align-items: center; padding: 0 14px; height: 44px; border: 1px solid var(--input); border-radius: var(--radius); background: var(--card); color: var(--foreground); font-family: var(--font-mono); font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.section { padding: 20px; }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin: -4px -4px 16px; padding: 0 4px; overflow-x: auto; }
.tab { background: none; border: 0; border-bottom: 2px solid transparent; padding: 10px 12px; font: 600 14px var(--font-sans); color: var(--muted-foreground); cursor: pointer; white-space: nowrap; }
.tab[aria-selected="true"] { color: var(--foreground); border-bottom-color: var(--primary); }
ol.steps { margin: 0; padding-left: 20px; }
ol.steps li + li { margin-top: 6px; }
ol.steps b { color: var(--foreground); font-weight: 600; }
.note { font-size: 13px; color: var(--muted-foreground); margin-top: 12px; }
.prompts { display: grid; gap: 8px; }
.prompt { display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); color: var(--foreground); cursor: pointer; text-align: left; font: 500 14px var(--font-sans); width: 100%; }
.prompt:hover { background: var(--accent); }
.prompt .copy-hint { margin-left: auto; color: var(--muted-foreground); font-size: 12px; white-space: nowrap; }
.flow { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 13px; }
.flow span.arrow { color: var(--muted-foreground); }
.hero { display: flex; gap: 20px; align-items: center; }
.hero img { width: 96px; height: 96px; flex: none; }
@media (max-width: 560px) { .hero img { display: none; } h1 { font-size: 24px; } }
.consent { max-width: 480px; margin: 0 auto; padding: 28px; }
.consent .who { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--background); color: var(--foreground); }
.consent ul { margin: 0; padding-left: 20px; }
.consent .actions { display: flex; gap: 8px; margin-top: 20px; }
.consent .actions .btn { flex: 1; }
.status-bad { color: var(--destructive); }
footer { max-width: 760px; margin: 0 auto; padding: 0 16px 40px; font-size: 13px; color: var(--muted-foreground); }
`;

function layout(title: string, body: string, extraHead = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
${HEAD_ASSETS}
<style>${THEME_CSS}${PAGE_CSS}</style>
${extraHead}
</head>
<body>
<header class="topbar"><div class="topbar-inner">
  <a class="brand" href="/"><img src="/brand/mark-96.png" alt="" />Bosphor</a>
  <span class="chip">Testnet</span>
  <span class="spacer"></span>
  <a href="https://docs.bosphor.xyz">Docs</a>
</div></header>
${body}
</body>
</html>`;
}

const STARTER_PROMPTS = [
  'Try Bosphor: store a photo on Walrus for me.',
  'Write a short poem about the Bosphorus and store it permanently with Bosphor.',
  'Show the files I stored with Bosphor and their proofs.',
];

export function landingPage(connectorUrl: string): string {
  const url = escapeHtml(connectorUrl);
  const tab = (id: string, label: string, selected: boolean) =>
    `<button class="tab" role="tab" id="tab-${id}" aria-controls="panel-${id}" aria-selected="${selected}" data-tab="${id}">${label}</button>`;
  const panel = (id: string, steps: string[], note: string, hidden: boolean) =>
    `<div role="tabpanel" id="panel-${id}" aria-labelledby="tab-${id}"${hidden ? ' hidden' : ''}>
      <ol class="steps">${steps.map((s) => `<li>${s}</li>`).join('')}</ol>
      <p class="note">${note}</p>
    </div>`;
  const body = `
<main class="stack">
  <div class="hero">
    <div class="stack">
      <div class="eyebrow">Try Bosphor from your AI assistant</div>
      <h1>Store a file on Walrus from Ethereum, by chatting.</h1>
      <p class="lede">Add one link to Claude, ChatGPT or Gemini. Sign in with GitHub and ask it to store a photo or a note.
      Bosphor pays on Sepolia, carries the intent over LayerZero, stores the file on Walrus and brings the proof back.
      No install, no wallet, no gas: we fund a testnet wallet for you.</p>
    </div>
    <img src="/brand/mascot-256.png" alt="" />
  </div>

  <div class="url-row">
    <div class="url-box" id="connector-url">${url}</div>
    <button class="btn btn-primary" id="copy-url" data-copy="${url}">Copy link</button>
  </div>

  <section class="card section">
    <div class="tabs" role="tablist">
      ${tab('claude', 'Claude', true)}${tab('chatgpt', 'ChatGPT', false)}${tab('gemini', 'Gemini', false)}
    </div>
    ${panel(
      'claude',
      [
        'Open <b>claude.ai</b> and go to <b>Settings</b>, then <b>Connectors</b>.',
        'Click <b>Add custom connector</b>, name it <b>Bosphor</b> and paste the link.',
        'Click <b>Connect</b> and sign in with GitHub.',
        'In a new chat, say <b>Try Bosphor</b>.',
      ],
      'Works on the web, desktop and mobile apps once added. You can pick a photo right inside the chat.',
      false,
    )}
    ${panel(
      'chatgpt',
      [
        'Open <b>chatgpt.com</b> and go to <b>Settings</b>, then <b>Apps</b>.',
        'Under <b>Advanced settings</b>, turn on <b>Developer mode</b>.',
        'Click <b>Create app</b>, name it <b>Bosphor</b>, paste the link and choose <b>OAuth</b>.',
        'Sign in with GitHub, then in a new chat add Bosphor from the <b>+</b> menu and say <b>Try Bosphor</b>.',
      ],
      'You can attach a photo to your message and ask ChatGPT to store it.',
      true,
    )}
    ${panel(
      'gemini',
      [
        'Open <b>gemini.google.com</b> and go to <b>Settings</b>, then <b>Apps</b>.',
        'Choose <b>Add a custom app</b> and paste the link.',
        'Sign in with GitHub.',
        'In a new chat, say <b>Try Bosphor</b>.',
      ],
      'Ask Gemini to write something and store it, or give it a public https link to a file.',
      true,
    )}
    <p class="note">Menus move around. If you cannot find the option, search your assistant's settings for "custom connector" or "custom app".</p>
  </section>

  <section class="stack">
    <h2>Things to ask</h2>
    <div class="prompts">
      ${STARTER_PROMPTS.map((p) => `<button class="prompt" data-copy="${escapeHtml(p)}">${escapeHtml(p)}<span class="copy-hint">Copy</span></button>`).join('')}
    </div>
  </section>

  <section class="card section stack">
    <h2>What happens when you store</h2>
    <div class="flow">
      <span class="chip">Pay on Sepolia</span><span class="arrow">→</span>
      <span class="chip">LayerZero</span><span class="arrow">→</span>
      <span class="chip">Sui</span><span class="arrow">→</span>
      <span class="chip">Walrus</span><span class="arrow">→</span>
      <span class="chip">Proof back on Sepolia</span>
    </div>
    <p>Each GitHub account gets 10 free stores on testnet, up to 5 MiB each. Your assistant shows explorer links for every hop,
    so you can check the round-trip yourself. To build the same flow into your app, see the
    <a href="https://docs.bosphor.xyz/docs/quickstart">quickstart</a>.</p>
  </section>
</main>
<footer>Testnet only. Files stored on Walrus are public; do not store anything private.</footer>
<script>
  document.querySelectorAll('[data-copy]').forEach(function (el) {
    el.addEventListener('click', function () {
      var text = el.getAttribute('data-copy');
      navigator.clipboard.writeText(text).then(function () {
        var target = el.querySelector('.copy-hint') || el;
        var old = target.textContent;
        target.textContent = 'Copied';
        setTimeout(function () { target.textContent = old; }, 1500);
      });
    });
  });
  document.querySelectorAll('[role="tab"]').forEach(function (tab) {
    tab.addEventListener('click', function () {
      document.querySelectorAll('[role="tab"]').forEach(function (t) {
        var on = t === tab;
        t.setAttribute('aria-selected', String(on));
        document.getElementById('panel-' + t.getAttribute('data-tab')).hidden = !on;
      });
    });
  });
</script>`;
  return layout('Bosphor for AI assistants', body, `<meta name="description" content="Try Bosphor from Claude, ChatGPT or Gemini with one link." />`);
}

export function consentPage(opts: { login: string; sessionId: string; clientName: string }): string {
  const body = `
<main>
  <form class="card consent stack" method="post" action="/oauth/consent">
    <div class="eyebrow">Connect ${escapeHtml(opts.clientName)}</div>
    <h1>Join the Bosphor developer trial</h1>
    <div class="who"><span class="mono">github.com/${escapeHtml(opts.login)}</span></div>
    <p>We will create and fund a Sepolia testnet wallet for you, and give you 10 free stores.</p>
    <ul>
      <li>Your GitHub username and the on-chain activity of your trial wallet may be used in Bosphor's milestone report to the Walrus Foundation.</li>
      <li>Files you store on Walrus are public. Do not store anything private.</li>
    </ul>
    <input type="hidden" name="session" value="${escapeHtml(opts.sessionId)}" />
    <div class="actions">
      <button class="btn btn-outline" type="submit" name="decision" value="deny">Cancel</button>
      <button class="btn btn-primary" type="submit" name="decision" value="allow">Continue</button>
    </div>
  </form>
</main>`;
  return layout('Connect Bosphor', body);
}

export function messagePage(title: string, message: string): string {
  const body = `
<main>
  <div class="card consent stack">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <p class="note">Questions? Reach the Bosphor team at <a href="https://docs.bosphor.xyz">docs.bosphor.xyz</a>.</p>
  </div>
</main>`;
  return layout(title, body);
}
