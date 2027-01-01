import { formatEther } from 'ethers';
import { formatSize } from './content.ts';
import { escapeHtml, layout } from './pages.ts';
import type { ProgressStep } from './progress.ts';

/**
 * A public receipt for one store at /r/<intentId>: the file, the Sepolia
 * payment read straight from the chain, and the round-trip hops. It lives on
 * our own origin, so it opens inside an assistant's browser without the bot
 * challenge public explorers put in front of their pages. It shows only
 * on-chain or public data (no GitHub identity).
 */
export interface ReceiptPayment {
  status: 'success' | 'reverted' | 'pending';
  from: string;
  valueWei: bigint;
  feeWei: bigint | null;
  blockNumber: number | null;
  timestamp: number | null;
}

export interface ReceiptData {
  intentId: string;
  filename: string | null;
  mimeType: string | null;
  size: number | null;
  status: 'proven' | 'failed' | 'in_progress';
  error: string | null;
  endEpoch: number | null;
  blobId: string | null;
  txHash: string | null;
  payment: ReceiptPayment | null;
  steps: ProgressStep[];
  /** Milliseconds since the payment for each completed hop, when the relayer reported it. */
  hopOffsets: Partial<Record<ProgressStep['key'], number>>;
  links: { etherscan: string | null; walruscan: string | null };
}

const RECEIPT_CSS = `
.receipt { max-width: 640px; margin: 0 auto; }
.rc-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.rc-head h1 { font-size: 22px; overflow-wrap: anywhere; }
.status { flex: none; font-size: 12px; font-weight: 600; border-radius: 999px; padding: 4px 10px; border: 1px solid var(--border); }
.status.ok { color: var(--success); background: color-mix(in srgb, var(--success) 10%, transparent); border-color: color-mix(in srgb, var(--success) 30%, transparent); }
.status.run { color: var(--warning); background: color-mix(in srgb, var(--warning) 10%, transparent); border-color: color-mix(in srgb, var(--warning) 30%, transparent); }
.status.bad { color: var(--destructive); background: color-mix(in srgb, var(--destructive) 10%, transparent); border-color: color-mix(in srgb, var(--destructive) 30%, transparent); }
.preview { margin-top: 16px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--background); display: grid; place-items: center; overflow: hidden; }
.preview img { display: block; max-width: 100%; max-height: 420px; }
.preview pre { margin: 0; padding: 16px; width: 100%; max-height: 360px; overflow: auto; white-space: pre-wrap; font: 13px/1.5 var(--font-mono); color: var(--foreground); }
.preview .none { padding: 28px 16px; font-size: 13px; color: var(--muted-foreground); text-align: center; }
.rc-card { padding: 20px; margin-top: 16px; }
.rc-card:first-child { margin-top: 0; }
.rc-block { margin-top: 20px; }
.rc-card h2 { font-size: 15px; margin-bottom: 10px; }
dl.kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 16px; margin: 0; font-size: 14px; }
dl.kv dt { color: var(--muted-foreground); }
dl.kv dd { margin: 0; color: var(--foreground); overflow-wrap: anywhere; }
dl.kv dd.mono { font-family: var(--font-mono); font-size: 13px; }
ol.journey { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
ol.journey li { display: flex; align-items: center; gap: 10px; font-size: 14px; color: var(--muted-foreground); }
ol.journey li.done { color: var(--foreground); }
ol.journey .mk { width: 18px; height: 18px; border-radius: 999px; display: grid; place-items: center; flex: none; border: 2px solid var(--input); font-size: 11px; font-weight: 700; color: #fff; }
ol.journey li.done .mk { background: var(--success); border-color: var(--success); }
ol.journey li.active .mk { border-color: var(--warning); }
ol.journey li.failed .mk { background: var(--destructive); border-color: var(--destructive); }
ol.journey .t { margin-left: auto; font: 12px var(--font-mono); color: var(--muted-foreground); }
.ext { display: flex; gap: 16px; flex-wrap: wrap; font-size: 13px; }
.err-box { margin-top: 16px; padding: 12px 14px; border-radius: var(--radius); color: var(--destructive); background: color-mix(in srgb, var(--destructive) 8%, transparent); font-size: 14px; }
`;

const short = (h: string) => (h.length > 20 ? `${h.slice(0, 10)}…${h.slice(-8)}` : h);

function offset(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `+${s}s` : `+${Math.floor(s / 60)}m ${s % 60}s`;
}

export function receiptPage(d: ReceiptData, fileUrl: string): string {
  const title = d.filename ?? 'Stored file';
  const statusChip =
    d.status === 'proven'
      ? '<span class="status ok">Stored on Walrus</span>'
      : d.status === 'failed'
        ? '<span class="status bad">Not stored</span>'
        : '<span class="status run">In progress</span>';

  let preview = '<div class="none">The file appears here once it is stored on Walrus.</div>';
  if (d.status === 'proven' && d.blobId) {
    if (d.mimeType?.startsWith('image/')) preview = `<img src="${escapeHtml(fileUrl)}" alt="${escapeHtml(title)}" />`;
    else if (d.mimeType === 'text/plain') preview = `<pre data-src="${escapeHtml(fileUrl)}" id="text-preview">Loading…</pre>`;
    else preview = `<div class="none"><a href="${escapeHtml(fileUrl)}">Open the file</a></div>`;
  }

  const p = d.payment;
  const payment = p
    ? `<dl class="kv">
        <dt>Status</dt><dd>${p.status === 'success' ? 'Success' : p.status === 'pending' ? 'Pending' : 'Reverted'}</dd>
        <dt>Paid</dt><dd>${escapeHtml(formatEther(p.valueWei))} Sepolia ETH</dd>
        ${p.feeWei != null ? `<dt>Network fee</dt><dd>${escapeHtml(formatEther(p.feeWei))} Sepolia ETH</dd>` : ''}
        <dt>From</dt><dd class="mono">${escapeHtml(p.from)}</dd>
        ${p.blockNumber != null ? `<dt>Block</dt><dd class="mono">${p.blockNumber}</dd>` : ''}
        ${p.timestamp != null ? `<dt>Time</dt><dd>${escapeHtml(new Date(p.timestamp * 1000).toUTCString())}</dd>` : ''}
        <dt>Transaction</dt><dd class="mono">${escapeHtml(d.txHash ? short(d.txHash) : '')}</dd>
      </dl>`
    : '<p class="hint">The payment has not reached Sepolia yet.</p>';

  const journey = d.steps
    .map((s) => {
      const mark = s.state === 'done' ? '✓' : s.state === 'failed' ? '!' : '';
      const t = d.hopOffsets[s.key];
      return `<li class="${s.state}"><span class="mk">${mark}</span>${escapeHtml(s.label)}${s.state === 'done' && t != null ? `<span class="t">${offset(t)}</span>` : ''}</li>`;
    })
    .join('');

  const ext = [
    d.links.walruscan ? `<a href="${escapeHtml(d.links.walruscan)}">Walruscan ↗</a>` : '',
    d.links.etherscan ? `<a href="${escapeHtml(d.links.etherscan)}">Etherscan ↗</a>` : '',
  ].join('');

  const body = `
<main class="receipt">
  <div class="card rc-card">
    <div class="eyebrow">Bosphor receipt</div>
    <div class="rc-head" style="margin-top: 6px;"><h1>${escapeHtml(title)}</h1>${statusChip}</div>
    ${d.status === 'failed' && d.error ? `<div class="err-box">${escapeHtml(d.error)}</div>` : ''}
    <div class="preview">${preview}</div>
    <div class="rc-block">
      <dl class="kv">
        ${d.size != null ? `<dt>Size</dt><dd>${escapeHtml(formatSize(d.size))}</dd>` : ''}
        ${d.mimeType ? `<dt>Type</dt><dd>${escapeHtml(d.mimeType)}</dd>` : ''}
        ${d.endEpoch != null ? `<dt>Stored until</dt><dd>Walrus epoch ${d.endEpoch}</dd>` : ''}
        <dt>Intent</dt><dd class="mono">${escapeHtml(short(d.intentId))}</dd>
      </dl>
    </div>
  </div>
  <div class="card rc-card">
    <h2>Round-trip</h2>
    <ol class="journey">${journey}</ol>
  </div>
  <div class="card rc-card">
    <h2>Payment on Sepolia</h2>
    ${payment}
  </div>
  ${ext ? `<div class="rc-block ext">${ext}</div>` : ''}
</main>
<footer style="margin-top: 24px;">Testnet. Files stored on Walrus are public.</footer>
<script>
  var pre = document.getElementById('text-preview');
  if (pre) fetch(pre.getAttribute('data-src')).then(function (r) { return r.text(); }).then(function (t) { pre.textContent = t.slice(0, 20000); }).catch(function () { pre.textContent = 'Could not load the text.'; });
</script>`;
  return layout(`${title} · Bosphor receipt`, body, `<style>${RECEIPT_CSS}</style>`);
}
