import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { formatEther } from 'ethers';
import { formatSize, MAX_STORE_BYTES } from './content.ts';

/** Files the picker accepts in one go (also capped by the stores left). */
export const MAX_FILES_PER_PICK = 10;
import type { StoreRecord } from './store-repo.ts';
import { storeProgress } from './progress.ts';
import { StoreRejectedError, type StoreService } from './store-service.ts';
import type { User } from './users.ts';
import { LEGACY_UPLOAD_WIDGET_URI, MCP_APP_MIME, uploadWidgetHtml, uploadWidgetUri } from './upload-widget.ts';

/**
 * The connector's MCP surface. Every tool answers in plain English first (the
 * assistant relays it) and adds structuredContent for hosts and widgets.
 */

export interface IntentHop {
  hop: string;
  txHash?: string;
  timestamp: number;
}

export interface ToolDeps {
  users: { get(id: number): Promise<User | null> };
  stores: StoreService;
  storeRepo: {
    get(userId: number, ref: string): Promise<StoreRecord | null>;
    listByUser(userId: number): Promise<StoreRecord[]>;
  };
  wallets: { addressFor(userId: number): Promise<string>; balanceOf(address: string): Promise<bigint> };
  uploads: {
    createSession(userId: number): Promise<{ token: string; expiresAt: Date }>;
    take(id: string, userId: number): Promise<{ bytes: Uint8Array; filename: string | null } | null>;
    takeLatestOfSession(token: string, userId: number): Promise<{ bytes: Uint8Array; filename: string | null } | null>;
  };
  /** Price of a store of `sizeBytes` in wei (escrow bucket plus forward fee estimate). */
  quote(sizeBytes: number): Promise<{ totalWei: bigint; breakdownUsd: Record<string, number> }>;
  fetchUrl(url: string): Promise<{ bytes: Uint8Array; finalUrl: string }>;
  readBlob(blobId: string): Promise<Uint8Array>;
  /** Relayer hops of an intent, or null when the public feed no longer has it. */
  intentHops(intentId: string): Promise<IntentHop[] | null>;
  baseUrl: URL;
  links: {
    evmTx: (h: string) => string;
    evmAddress: (a: string) => string;
    lzTx: (h: string) => string;
    suiTx: (d: string) => string;
    walrusBlob: (blobId: string) => string;
    walruscanBlob: (blobId: string) => string;
  };
  limit: number;
}

const text = (t: string, structured?: Record<string, unknown>): CallToolResult => ({
  content: [{ type: 'text', text: t }],
  ...(structured ? { structuredContent: structured } : {}),
});
const fail = (t: string): CallToolResult => ({ content: [{ type: 'text', text: t }], isError: true });

const STATUS_TEXT: Record<StoreRecord['status'], string> = {
  reserved: 'Preparing',
  funding: 'Funding your testnet wallet',
  submitting: 'Paying on Sepolia',
  submitted: 'Paid on Sepolia, sending the file to Bosphor',
  uploaded: 'On its way: LayerZero to Sui, then Walrus',
  proven: 'Stored on Walrus, proof is back on Sepolia',
  failed: 'Failed',
};

const HOP_TEXT: Record<string, string> = {
  submitted: 'Intent submitted on Sepolia',
  received: 'Received on Sui over LayerZero',
  stored_walrus: 'Stored on Walrus',
  recorded_sui: 'Store recorded on Sui',
  proof_sent: 'Proof sent back to Sepolia',
};

export function buildServer(deps: ToolDeps, userId: number): McpServer {
  const server = new McpServer(
    { name: 'bosphor', title: 'Bosphor', version: '0.1.0' },
    {
      instructions:
        'Bosphor stores files on Walrus from Ethereum Sepolia (testnet) through LayerZero and Sui, and returns a storage proof. ' +
        'Each user has a funded testnet wallet and a fixed number of free stores. When the user wants to try Bosphor, call whoami first. ' +
        'To store a photo or file from their device, call open_uploader (it shows a file picker in the chat); if the user attached a file in ChatGPT, use store_attachment. ' +
        'To store text, use store_text; for a public https link, use store_url. After a store, call store_status until it is proven and share the explorer links. ' +
        'Never ask the user for a private key, a wallet or testnet ETH: the connector handles all of it. ' +
        'Never ask the user for a store id, an upload id or a file size either: store_status and read_file default to the latest store, list_my_files shows every id, and quote is optional. ' +
        'store_uploaded_files and store_uploaded_file are called only by the file picker; do not call them yourself.',
    },
  );

  const me = async () => {
    const user = await deps.users.get(userId);
    if (!user || !user.eligible) throw new StoreRejectedError('This account is not part of the developer trial.');
    return user;
  };

  const describe = (s: StoreRecord) => {
    const lines = [`Store #${s.id}${s.filename ? ` (${s.filename})` : ''}: ${STATUS_TEXT[s.status]}.`];
    if (s.size != null) lines.push(`Size: ${formatSize(s.size)}${s.mimeType ? `, ${s.mimeType}` : ''}.`);
    if (s.totalWei) lines.push(`Paid: ${formatEther(BigInt(s.totalWei))} Sepolia ETH (from your trial wallet).`);
    if (s.txHash) lines.push(`Sepolia transaction: ${deps.links.evmTx(s.txHash)}`);
    if (s.txHash) lines.push(`LayerZero message: ${deps.links.lzTx(s.txHash)}`);
    if (s.intentId) lines.push(`Intent id: ${s.intentId}`);
    if (s.blobId) lines.push(`Walrus blob: ${deps.links.walrusBlob(s.blobId)}`);
    if (s.endEpoch != null) lines.push(`Stored until Walrus epoch ${s.endEpoch}.`);
    if (s.error) lines.push(`What went wrong: ${s.error}`);
    return lines.join('\n');
  };

  const structured = (s: StoreRecord) => ({
    id: s.id,
    status: s.status,
    filename: s.filename,
    size: s.size,
    mimeType: s.mimeType,
    intentId: s.intentId,
    txHash: s.txHash,
    blobId: s.blobId,
    walrusUrl: s.blobId ? deps.links.walrusBlob(s.blobId) : null,
    endEpoch: s.endEpoch,
    error: s.error,
  });

  /** A user's store by id, or their latest store when no id is given. */
  const findStore = async (id: string | undefined) =>
    id ? deps.storeRepo.get(userId, id.replace(/^#/, '')) : ((await deps.storeRepo.listByUser(userId))[0] ?? null);

  const runStore = async (input: { source: 'text' | 'url' | 'file'; filename: string | null; bytes: Uint8Array }) => {
    try {
      await me();
      const s = await deps.stores.startStore(userId, input);
      const followUp =
        s.status === 'failed'
          ? ''
          : '\nThe round-trip usually takes one to three minutes. Call store_status with this id to follow it.';
      return text(describe(s) + followUp, structured(s));
    } catch (err) {
      if (err instanceof StoreRejectedError) return fail(err.message);
      throw err;
    }
  };

  server.registerTool(
    'whoami',
    {
      title: 'Your Bosphor trial',
      description: 'Show the signed-in GitHub account, the testnet wallet, its balance and how many free stores are left. Call this first when the user wants to try Bosphor.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      const user = await me();
      const address = await deps.wallets.addressFor(userId);
      const balance = await deps.wallets.balanceOf(address);
      const left = await deps.stores.remaining(userId);
      const msg = [
        `Signed in as github.com/${user.githubLogin}.`,
        `Your Sepolia trial wallet: ${address} (${deps.links.evmAddress(address)}), balance ${formatEther(balance)} ETH. Bosphor tops it up for you, so you never need a faucet.`,
        `Free stores left: ${left} of ${deps.limit}. Files up to ${formatSize(MAX_STORE_BYTES)}: images, PDF or text.`,
        left > 0
          ? 'Try: "store a photo" (I will show a file picker), "write a haiku and store it", or "store this link: https://...".'
          : 'You have used all your free stores. Thank you for trying Bosphor!',
      ].join('\n');
      return text(msg, { github: user.githubLogin, address, balanceWei: balance.toString(), storesLeft: left, limit: deps.limit });
    },
  );

  server.registerTool(
    'quote',
    {
      title: 'Price a store',
      description: 'Price storing a file of a given size on Walrus through Bosphor, in Sepolia ETH. The trial pays this for the user.',
      inputSchema: {
        sizeBytes: z.number().int().positive().max(MAX_STORE_BYTES).optional().describe('File size in bytes. Leave out to price a typical 1 MiB photo; never ask the user for it.'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ sizeBytes: requested }) => {
      const sizeBytes = requested ?? 1024 * 1024;
      const q = await deps.quote(sizeBytes);
      const usd = Object.entries(q.breakdownUsd)
        .map(([k, v]) => `${k}: $${v.toFixed(4)}`)
        .join(', ');
      return text(
        `Storing ${formatSize(sizeBytes)} costs about ${formatEther(q.totalWei)} Sepolia ETH, paid once on Sepolia. Breakdown (USD at live prices): ${usd}. ` +
          'In this trial your wallet is funded by Bosphor, so you pay nothing.',
        { sizeBytes, totalWei: q.totalWei.toString(), breakdownUsd: q.breakdownUsd },
      );
    },
  );

  server.registerTool(
    'store_text',
    {
      title: 'Store text on Walrus',
      description: 'Store a piece of text (a note, poem, JSON, code, CSV) permanently on Walrus through Bosphor, paid on Sepolia. Uses one of the user\'s free stores.',
      inputSchema: {
        text: z.string().min(1).describe('The exact text to store'),
        filename: z.string().max(120).optional().describe('A short file name such as poem.txt'),
      },
    },
    async ({ text: body, filename }) =>
      runStore({ source: 'text', filename: filename ?? null, bytes: new TextEncoder().encode(body) }),
  );

  server.registerTool(
    'store_url',
    {
      title: 'Store a file from a link',
      description: 'Download a public https file (image, PDF or text, up to 5 MiB) and store it on Walrus through Bosphor. Uses one of the user\'s free stores.',
      inputSchema: { url: z.string().url().describe('Public https link to the file') },
    },
    async ({ url }) => {
      let fetched: { bytes: Uint8Array; finalUrl: string };
      try {
        fetched = await deps.fetchUrl(url);
      } catch (err) {
        return fail(`I could not download that link: ${err instanceof Error ? err.message : String(err)}`);
      }
      const name = decodeURIComponent(new URL(fetched.finalUrl).pathname.split('/').pop() || '') || null;
      return runStore({ source: 'url', filename: name, bytes: fetched.bytes });
    },
  );

  const widgetResource = (name: string, uri: string) =>
    server.registerResource(name, uri, { title: 'Bosphor file picker', mimeType: MCP_APP_MIME }, async () => ({
      contents: [
        {
          uri,
          mimeType: MCP_APP_MIME,
          text: uploadWidgetHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
              csp: {
                connectDomains: [deps.baseUrl.origin],
                resourceDomains: [
                  'https://fonts.googleapis.com',
                  'https://fonts.gstatic.com',
                  'https://api.fontshare.com',
                  'https://cdn.fontshare.com',
                ],
              },
            },
          },
        },
      ],
    }));

  widgetResource('upload-widget', uploadWidgetUri());
  widgetResource('upload-widget-legacy', LEGACY_UPLOAD_WIDGET_URI);

  server.registerTool(
    'open_uploader',
    {
      title: 'Pick files to store',
      description: 'Show a file picker inside the chat so the user can choose up to 10 photos, PDFs or text files from their device and store them on Walrus through Bosphor.',
      _meta: { ui: { resourceUri: uploadWidgetUri() }, 'ui/resourceUri': uploadWidgetUri() },
    },
    async () => {
      await me();
      const left = await deps.stores.remaining(userId);
      if (left === 0) return fail(`You have used all ${deps.limit} free stores of the trial.`);
      const session = await deps.uploads.createSession(userId);
      return text(
        `A file picker is shown in the chat. Pick up to ${Math.min(left, MAX_FILES_PER_PICK)} files at a time; they are stored as soon as you pick them. ` +
          'If no picker appears, your app does not support it yet: send a public https link to the file or ask me to store text instead.',
        {
          uploadUrl: new URL(`/upload/${session.token}`, deps.baseUrl).toString(),
          // For pickers a host cached before multi-file support: they send this
          // back to store_uploaded_file after uploading one file.
          uploadId: session.token,
          expiresAt: session.expiresAt.toISOString(),
          maxFiles: MAX_FILES_PER_PICK,
          storesLeft: left,
          limit: deps.limit,
        },
      );
    },
  );

  server.registerTool(
    'store_uploaded_files',
    {
      title: 'Store the picked files',
      description: 'Internal: called only by the Bosphor file picker after the user picks files. Do not call it yourself and never ask the user for upload ids; use open_uploader instead.',
      inputSchema: { uploadIds: z.array(z.string().min(10)).min(1).max(MAX_FILES_PER_PICK) },
      _meta: { ui: { resourceUri: uploadWidgetUri(), visibility: ['app'] } },
    },
    async ({ uploadIds }) => {
      await me();
      const results: Record<string, unknown>[] = [];
      for (const uploadId of uploadIds) {
        const slot = await deps.uploads.take(uploadId, userId);
        if (!slot) {
          results.push({ uploadId, status: 'failed', error: 'This upload expired or was already used.' });
          continue;
        }
        try {
          // Start every store without waiting; the service funds and submits
          // them one by one and the picker follows them with store_status.
          const s = await deps.stores.startStore(userId, { source: 'file', filename: slot.filename, bytes: slot.bytes }, { wait: false });
          results.push({ uploadId, ...structured(s), progress: storeProgress(s, [], deps.links) });
        } catch (err) {
          if (!(err instanceof StoreRejectedError)) throw err;
          results.push({ uploadId, filename: slot.filename, status: 'failed', error: err.message });
        }
      }
      const started = results.filter((r) => r.status !== 'failed');
      const storesLeft = await deps.stores.remaining(userId);
      const lines = results.map((r) =>
        r.status === 'failed' ? `${r.filename ?? 'A file'}: not stored (${r.error})` : `Store #${r.id} (${r.filename ?? 'file'}): started`,
      );
      return text(
        `${started.length} of ${results.length} file${results.length === 1 ? '' : 's'} started.\n${lines.join('\n')}\n` +
          'Each round-trip takes one to three minutes. Call store_status with a store id to follow it.',
        { stores: results, storesLeft },
      );
    },
  );

  server.registerTool(
    'store_uploaded_file',
    {
      title: 'Store the picked file',
      description: 'Internal: called only by an older Bosphor file picker. Do not call it yourself and never ask the user for upload ids; use open_uploader instead.',
      inputSchema: { uploadId: z.string().min(10) },
      _meta: { ui: { resourceUri: uploadWidgetUri(), visibility: ['app'] } },
    },
    async ({ uploadId }) => {
      await me();
      const file = (await deps.uploads.take(uploadId, userId)) ?? (await deps.uploads.takeLatestOfSession(uploadId, userId));
      if (!file) return fail('I could not find the picked file. Pick it again.');
      return runStore({ source: 'file', filename: file.filename, bytes: file.bytes });
    },
  );

  server.registerTool(
    'store_attachment',
    {
      title: 'Store an attached file',
      description: 'Store a file the user attached to their message (ChatGPT) on Walrus through Bosphor. Uses one of the user\'s free stores.',
      inputSchema: {
        file: z
          .object({
            download_url: z.string().url(),
            file_id: z.string(),
            mime_type: z.string().optional(),
            file_name: z.string().optional(),
          })
          .describe('The attached file'),
      },
      _meta: { 'openai/fileParams': ['file'] },
    },
    async ({ file }) => {
      let fetched: { bytes: Uint8Array; finalUrl: string };
      try {
        fetched = await deps.fetchUrl(file.download_url);
      } catch (err) {
        return fail(`I could not read the attachment: ${err instanceof Error ? err.message : String(err)}`);
      }
      return runStore({ source: 'file', filename: file.file_name ?? null, bytes: fetched.bytes });
    },
  );

  server.registerTool(
    'store_status',
    {
      title: 'Follow a store',
      description: 'Show where a store is in the round-trip (Sepolia, LayerZero, Sui, Walrus, proof back) with explorer links. Accepts the store id or intent id.',
      inputSchema: { id: z.string().min(1).optional().describe('Store id (e.g. 3) or intent id (0x...). Leave out for the latest store; never ask the user for it.') },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      await me();
      const s = await findStore(id);
      if (!s) return fail(id ? `I could not find store ${id} for your account. Call list_my_files to see your stores.` : 'You have not stored anything yet.');
      const lines = [describe(s)];
      const hops = s.intentId && s.status !== 'proven' ? await deps.intentHops(s.intentId).catch(() => null) : null;
      if (hops && hops.length > 0) {
        lines.push('', 'Hops so far:');
        for (const h of hops) {
          const link = h.txHash ? (h.txHash.startsWith('0x') ? deps.links.evmTx(h.txHash) : deps.links.suiTx(h.txHash)) : '';
          lines.push(`- ${HOP_TEXT[h.hop] ?? h.hop}${link ? `: ${link}` : ''}`);
        }
      }
      if (!['proven', 'failed'].includes(s.status)) lines.push('', 'Still in progress. Check again in about 30 seconds.');
      return text(lines.join('\n'), { ...structured(s), hops: hops ?? [], progress: storeProgress(s, hops ?? [], deps.links) });
    },
  );

  server.registerTool(
    'list_my_files',
    {
      title: 'Your stored files',
      description: 'List the files the user stored through Bosphor with their status and Walrus links.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      await me();
      const all = await deps.storeRepo.listByUser(userId);
      if (all.length === 0) return text('You have not stored anything yet. Try storing a photo or a short note.', { stores: [] });
      const lines = all.map(
        (s) =>
          `#${s.id} ${s.filename ?? s.mimeType ?? 'file'}: ${STATUS_TEXT[s.status]}${s.blobId ? `, ${deps.links.walrusBlob(s.blobId)}` : ''}`,
      );
      return text(lines.join('\n'), { stores: all.map(structured) });
    },
  );

  server.registerTool(
    'read_file',
    {
      title: 'Read a stored file back',
      description: 'Read one of the user\'s stored files back from Walrus, to show it is really stored. Accepts the store id or intent id.',
      inputSchema: { id: z.string().min(1).optional().describe('Store id or intent id. Leave out for the latest store; never ask the user for it.') },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      await me();
      const s = await findStore(id);
      if (!s) return fail(id ? `I could not find store ${id} for your account.` : 'You have not stored anything yet.');
      if (!s.blobId) return fail(`Store #${s.id} is not on Walrus yet (${STATUS_TEXT[s.status]}).`);
      const bytes = await deps.readBlob(s.blobId);
      const url = deps.links.walrusBlob(s.blobId);
      if (s.mimeType?.startsWith('image/') && bytes.length <= 1_000_000) {
        return {
          content: [
            { type: 'text', text: `Read ${formatSize(bytes.length)} back from Walrus: ${url}` },
            { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: s.mimeType },
          ],
        };
      }
      if (s.mimeType === 'text/plain') {
        const body = new TextDecoder().decode(bytes.slice(0, 20_000));
        return text(`Read back from Walrus (${url}):\n\n${body}`);
      }
      return text(`Read ${formatSize(bytes.length)} back from Walrus. Open it here: ${url}`);
    },
  );

  server.registerPrompt(
    'try_bosphor',
    { title: 'Try Bosphor', description: 'A guided first store on Walrus through Bosphor.' },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              'I want to try Bosphor. Call whoami, tell me in two sentences what Bosphor does, then offer three options: ' +
              'store a photo from my device (open_uploader), write something short and store it (store_text), or store a public link (store_url). ' +
              'After I store something, follow it with store_status until the proof is back and show me the explorer links.',
          },
        },
      ],
    }),
  );

  return server;
}
