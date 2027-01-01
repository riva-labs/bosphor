import express, { type Request, type Response } from 'express';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { BosphorOAuthProvider } from './oauth.ts';
import { SCOPE } from './oauth.ts';
import { landingPage, messagePage } from './pages.ts';
import { receiptPage } from './receipt.ts';
import type { ReceiptService } from './receipt-service.ts';
import { buildServer, type ToolDeps } from './tools.ts';
import type { Uploads } from './uploads.ts';
import type { Metrics } from './metrics.ts';
import { MAX_STORE_BYTES } from './content.ts';

/**
 * HTTP surface on one origin. The root path is both the landing page (browsers)
 * and the MCP endpoint (MCP clients), so the link we hand out is the link that
 * gets pasted into an assistant.
 */
export interface AppDeps {
  baseUrl: URL;
  oauth: BosphorOAuthProvider;
  tools: ToolDeps;
  uploads: Uploads;
  metrics: Metrics;
  receipts: Pick<ReceiptService, 'data' | 'file'>;
}

/** A browser asking for the page, as opposed to an MCP client. */
function wantsHtml(req: Request): boolean {
  const accept = req.get('accept') ?? '';
  return req.method === 'GET' && accept.includes('text/html') && !accept.includes('text/event-stream');
}

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  // Behind the Cloudflare tunnel: one proxy hop, so req.ip is the client.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const publicDir = fileURLToPath(new URL('../public', import.meta.url));
  app.use('/brand', express.static(`${publicDir}/brand`, { maxAge: '7d' }));

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  // Prometheus scrapes over the compose network; never expose metrics through
  // the tunnel (Cloudflare adds cf-connecting-ip to every edge request).
  app.get('/metrics', async (req, res) => {
    if (req.get('cf-connecting-ip')) {
      res.status(404).end();
      return;
    }
    res.type(deps.metrics.registry.contentType).send(await deps.metrics.registry.metrics());
  });

  // Public store receipts: on our own origin so they open in an assistant's
  // browser (public explorers challenge it), with the file served typed.
  app.get('/r/:intentId', async (req, res) => {
    const id = String(req.params.intentId);
    const data = await deps.receipts.data(id);
    if (!data) {
      res.status(404).type('html').send(messagePage('Receipt not found', 'There is no Bosphor store with this id.'));
      return;
    }
    res.set('cache-control', data.status === 'in_progress' ? 'no-store' : 'public, max-age=300');
    res.type('html').send(receiptPage(data, `/r/${id}/file`));
  });
  app.get('/r/:intentId/file', async (req, res) => {
    const file = await deps.receipts.file(String(req.params.intentId)).catch(() => null);
    if (!file) {
      res.status(404).end();
      return;
    }
    res.set({
      'content-type': file.mimeType,
      'cache-control': 'public, max-age=86400, immutable',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    });
    res.send(Buffer.from(file.bytes));
  });

  // Advertise Client ID Metadata Document support next to the standard metadata.
  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json({
      ...createOAuthMetadata({ provider: deps.oauth, issuerUrl: deps.baseUrl, scopesSupported: [SCOPE] }),
      client_id_metadata_document_supported: true,
    });
  });

  app.use(
    mcpAuthRouter({
      provider: deps.oauth,
      issuerUrl: deps.baseUrl,
      resourceServerUrl: deps.baseUrl,
      scopesSupported: [SCOPE],
      resourceName: 'Bosphor',
      serviceDocumentationUrl: new URL('https://docs.bosphor.xyz/docs/try-with-ai'),
    }),
  );
  app.use(deps.oauth.routes());

  // The picker PUTs each file to its upload session from the host's sandbox
  // origin. The unguessable session token is the credential, so any origin may call.
  app.options('/upload/:id', (_req, res) => {
    res.set({
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'PUT',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
    });
    res.status(204).end();
  });
  app.put(
    '/upload/:id',
    express.raw({ type: () => true, limit: MAX_STORE_BYTES }),
    async (req: Request, res: Response) => {
      res.set('access-control-allow-origin', '*');
      const bytes = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : new Uint8Array();
      const filename = typeof req.query.filename === 'string' ? req.query.filename.slice(0, 200) : null;
      const uploadId = await deps.uploads.addFile(String(req.params.id), bytes, filename);
      if (!uploadId) {
        res.status(410).type('text').send('This file picker has expired. Ask the assistant to open it again.');
        return;
      }
      res.json({ uploadId, size: bytes.length });
    },
  );

  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(deps.baseUrl);
  const bearer = requireBearerAuth({ verifier: deps.oauth, requiredScopes: [SCOPE], resourceMetadataUrl });

  const mcp = async (req: Request, res: Response) => {
    const userId = req.auth?.extra?.userId as number | undefined;
    if (typeof userId !== 'number') {
      res.status(401).end();
      return;
    }
    // Stateless: one server and transport per request, scoped to this user.
    const server = buildServer(deps.tools, userId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };

  app.get('/', (req, res, next) => {
    if (wantsHtml(req)) {
      res.type('html').send(landingPage(deps.baseUrl.toString()));
      return;
    }
    next();
  });
  app.post('/', express.json({ limit: '8mb' }), bearer, mcp);
  app.get('/', bearer, (_req, res) => {
    // Stateless server: no standalone SSE stream.
    res.status(405).set('allow', 'POST').end();
  });
  app.delete('/', (_req, res) => {
    res.status(405).set('allow', 'POST').end();
  });

  return app;
}
