import { Injectable, Logger } from '@nestjs/common';
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { SuiService, SuiLzEvent } from './sui.service';
import { MetricsService } from '../../metrics/metrics.service';
import { CURSOR_FILE_NAME, MAX_BACKOFF_MS, POLL_INTERVAL_MS } from '../../common/constants';

const CURSOR_FILE = resolve(__dirname, '../../../', CURSOR_FILE_NAME);

/** Max page size the Sui GraphQL service allows for `events`. */
const EVENTS_PAGE_SIZE = 50;

const WATERMARK_QUERY = `query { checkpoint { sequenceNumber } }`;

const EVENTS_QUERY = `
  query IntentReceived($type: String!, $after: String, $afterCheckpoint: UInt53!, $beforeCheckpoint: UInt53!, $first: Int!) {
    events(
      first: $first
      after: $after
      filter: { type: $type, afterCheckpoint: $afterCheckpoint, beforeCheckpoint: $beforeCheckpoint }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        contents { json }
        transaction { digest effects { checkpoint { sequenceNumber } } }
      }
    }
  }
`;

interface EventNode {
  contents?: { json?: Record<string, unknown> | null } | null;
  transaction?: {
    digest?: string | null;
    effects?: { checkpoint?: { sequenceNumber?: number | string | null } | null } | null;
  } | null;
}

interface EventsPage {
  events?: {
    pageInfo: { hasNextPage: boolean; endCursor?: string | null };
    nodes: EventNode[];
  } | null;
}

@Injectable()
export class SuiCheckpointService {
  private readonly logger = new Logger(SuiCheckpointService.name);
  private onEventCallback?: (event: SuiLzEvent) => Promise<void>;
  private stopped = false;

  constructor(
    private readonly sui: SuiService,
    private readonly metrics: MetricsService,
  ) {}

  /**
   * Register a callback for IntentReceived events.
   */
  setOnEventCallback(cb: (event: SuiLzEvent) => Promise<void>) {
    this.onEventCallback = cb;
  }

  /**
   * Start polling Sui for IntentReceived events. Called by IntentProcessor after
   * the event callback is registered, avoiding a race where backfilled events
   * arrive before the callback is set.
   */
  startStreaming() {
    if (!this.sui.getLzPackageId()) return;
    this.runPoll().catch((err) => this.logger.error(`Event poll fatal error: ${err}`));
  }

  /**
   * Stop the poll gracefully.
   */
  stop() {
    this.stopped = true;
  }

  private readCursor(): bigint | null {
    try {
      const data = readFileSync(CURSOR_FILE, 'utf-8').trim();
      return BigInt(data);
    } catch {
      return null;
    }
  }

  private writeCursor(checkpoint: bigint) {
    writeFileSync(CURSOR_FILE, checkpoint.toString());
  }

  /**
   * Poll Sui GraphQL for IntentReceived events on a fixed interval.
   *
   * The cursor is the last checkpoint whose events are fully handled. Each pass
   * reads the indexer's checkpoint watermark H, pages every IntentReceived event
   * in (cursor, H] in order, and only then moves the cursor to H, so no event
   * can be skipped.
   *
   * This replaced a sequential scan that fetched every checkpoint over gRPC
   * (#563). That cost one round-trip per checkpoint whether or not it held one
   * of our events, so a slow or rate-limited fullnode left it permanently
   * behind the chain. An event query costs one request per 50 of our events.
   * (The live `subscribeCheckpoints` stream was ruled out earlier: it drops and
   * resubscribes from the latest checkpoint, silently skipping events.)
   */
  private async runPoll() {
    // Start from the current checkpoint on first run so we process intents from
    // now forward instead of replaying all of chain history.
    if (this.readCursor() === null) {
      const current = await this.fetchWatermark();
      this.writeCursor(current);
      this.logger.log(`Initialized checkpoint cursor at ${current}`);
    } else {
      this.logger.log(`Resuming from checkpoint ${this.readCursor()}`);
    }

    let backoffMs = 1000;
    while (!this.stopped) {
      try {
        const cursor = this.readCursor();
        if (cursor !== null) {
          await this.poll(cursor);
        }
        backoffMs = 1000; // reset after a clean pass
        await this.sleep(POLL_INTERVAL_MS);
      } catch (err) {
        if (this.stopped) break;
        this.logger.warn(`Event poll error: ${err}. Retrying in ${backoffMs}ms...`);
        await this.sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** Latest checkpoint the GraphQL indexer has fully ingested. */
  private async fetchWatermark(): Promise<bigint> {
    const data = await this.query<{ checkpoint?: { sequenceNumber?: number | string } | null }>(
      WATERMARK_QUERY,
      {},
    );
    const seq = data.checkpoint?.sequenceNumber;
    if (seq === undefined || seq === null)
      throw new Error('GraphQL returned no checkpoint watermark');
    return BigInt(seq);
  }

  private async query<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.sui.getGraphQLClient().query<T>({ query, variables });
    if (res.errors?.length) {
      throw new Error(`GraphQL error: ${res.errors.map((e) => e.message).join('; ')}`);
    }
    if (!res.data) throw new Error('GraphQL returned no data');
    return res.data;
  }

  /**
   * Report how far the cursor trails the chain. Measured against the fullnode
   * rather than the indexer watermark so indexer lag shows up too. Best-effort:
   * a failing fullnode must not block intake, which only needs GraphQL.
   */
  private async reportLag(cursor: bigint): Promise<void> {
    try {
      const latest = BigInt(await this.sui.getCheckpoint());
      this.metrics.setCheckpointCursorLag(Number(latest > cursor ? latest - cursor : 0n));
    } catch {
      // Lag is observability only.
    }
  }

  async poll(cursor: bigint): Promise<void> {
    await this.reportLag(cursor);
    const watermark = await this.fetchWatermark();
    if (cursor >= watermark) return;

    const type = `${this.sui.getLzPackageId()}::lz_receiver::IntentReceived`;
    let after: string | null = null;
    for (;;) {
      if (this.stopped) return; // cursor untouched: the next run resumes here
      const page: EventsPage = await this.query<EventsPage>(EVENTS_QUERY, {
        type,
        after,
        afterCheckpoint: Number(cursor),
        beforeCheckpoint: Number(watermark + 1n),
        first: EVENTS_PAGE_SIZE,
      });
      const events = page.events;
      if (!events) throw new Error('GraphQL returned no events connection');

      let lastCheckpoint: bigint | null = null;
      for (const node of events.nodes) {
        const lzEvent = this.toLzEvent(node);
        if (lzEvent && this.onEventCallback) {
          await this.onEventCallback(lzEvent);
        }
        const seq = node.transaction?.effects?.checkpoint?.sequenceNumber;
        if (seq !== undefined && seq !== null) lastCheckpoint = BigInt(seq);
      }

      if (!events.pageInfo.hasNextPage) break;
      // Checkpoints before the last event's are fully handled; its own may hold
      // more events on the next page. Saving progress keeps a long catch-up from
      // restarting at the beginning after a crash.
      if (lastCheckpoint !== null && lastCheckpoint - 1n > cursor) {
        this.writeCursor(lastCheckpoint - 1n);
      }
      after = events.pageInfo.endCursor ?? null;
      if (after === null) throw new Error('GraphQL reported more events but no endCursor');
    }

    this.writeCursor(watermark);
  }

  /**
   * Decode an IntentReceived GraphQL event node. The event JSON follows Sui's
   * Move-to-JSON rules: byte vectors (intent_id) are base64 strings, u8/u32 are
   * numbers, and u64/u256 (deadline, nonce, committed_blob_id) are decimal
   * strings. M3 (#238) replaced the in-band `payload` with the committed
   * reference fields.
   */
  toLzEvent(node: EventNode): SuiLzEvent | null {
    const json = node.contents?.json;
    if (!json || typeof json !== 'object') return null;

    const str = (v: unknown): string | undefined =>
      typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : undefined;

    const intentB64 = str(json.intent_id);
    const intentIdBytes = intentB64 ? Buffer.from(intentB64, 'base64') : Buffer.alloc(0);
    if (intentIdBytes.length === 0) return null;

    return {
      intentId: '0x' + intentIdBytes.toString('hex'),
      // The Sui digest of the delivery tx that emitted IntentReceived. This is
      // the "Delivered to Sui" hop's on-chain proof; threaded through so the feed
      // (and the dApp journey) can link it on Suiscan.
      deliveryDigest: node.transaction?.digest ?? '',
      committedBlobId: str(json.committed_blob_id) ?? '0',
      size: num(json.size) ?? 0,
      encodingType: num(json.encoding_type) ?? 0,
      storageEpochs: num(json.storage_epochs),
      deadline: BigInt(str(json.deadline) ?? '0'),
      srcEid: num(json.src_eid) ?? 0,
      nonce: BigInt(str(json.nonce) ?? '0'),
    };
  }
}
