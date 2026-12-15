import { Logger } from '@nestjs/common';
// IntentProcessor transitively imports SolanaService, which imports
// @solana/web3.js (heavy transitive ESM). SolanaService is provided as a mock
// here, so stub the module to keep the spec pure.
jest.mock('@solana/web3.js', () => ({
  Connection: class {},
  PublicKey: class {},
  Keypair: class {},
  Transaction: class {},
  TransactionInstruction: class {},
  sendAndConfirmTransaction: jest.fn(),
}));

import { WalrusUnavailableError } from '../walrus/walrus.service';
import { IntentProcessor } from './intent.processor';
import { StagedIntentRow } from '../staged/staged-intent.types';

// A committed blob id and its base64url form, matching the ingest spec so
// blobIdMatches(row.blobId, commitment.committedBlobId) holds.
const COMMITTED_BYTES = Buffer.from('cd'.repeat(32), 'hex');
const COMMITTED_HEX = '0x' + COMMITTED_BYTES.toString('hex');
const COMMITTED_B64URL = COMMITTED_BYTES.toString('base64url');
const OTHER_B64URL = Buffer.from('11'.repeat(32), 'hex').toString('base64url');

const SOLANA_SRC_EID = 40168;

function makeRow(o: Partial<StagedIntentRow> = {}): StagedIntentRow {
  return {
    intentId: '0xintent',
    committedBlobId: COMMITTED_HEX,
    size: 5,
    deadline: Date.now() + 60_000,
    srcEid: 40161,
    received: true,
    hasBytes: true,
    blobId: COMMITTED_B64URL,
    walrusObjectId: undefined,
    walrusBlobId: undefined,
    endEpoch: undefined,
    storeDigest: undefined,
    returned: false,
    ledgered: false,
    state: 'active',
    attempts: 0,
    nextAttemptAt: 0,
    createdAt: 1,
    updatedAt: 1,
    ...o,
  };
}

function build(
  rows: StagedIntentRow[] = [],
  cfgOverrides: Record<string, unknown> = {},
  guardDeps: {
    breakEven?: unknown;
    reconciler?: unknown;
    escrowReader?: unknown;
    ledger?: unknown;
  } = {},
) {
  const staged = {
    markReceived: jest.fn().mockResolvedValue({ recorded: true }),
    drainDue: jest.fn().mockResolvedValue(rows),
    fetchBytes: jest.fn().mockResolvedValue(Buffer.from('hello')),
    persistWalrusResume: jest.fn().mockResolvedValue(undefined),
    persistUpload: jest.fn().mockResolvedValue(undefined),
    persistStore: jest.fn().mockResolvedValue(undefined),
    markReturned: jest.fn().mockResolvedValue(undefined),
    freeBytes: jest.fn().mockResolvedValue(undefined),
    markDone: jest.fn().mockResolvedValue(undefined),
    markDead: jest.fn().mockResolvedValue(undefined),
    reschedule: jest.fn().mockResolvedValue(undefined),
    claimForByteRecovery: jest.fn().mockResolvedValue([]),
    rescheduleByteRecovery: jest.fn().mockResolvedValue(undefined),
  };
  const walrus = {
    upload: jest.fn().mockResolvedValue({
      // A valid 32-byte base64url blob id so the return leg's canonical
      // big-endian conversion (walrusBlobIdToField) succeeds.
      blobId: COMMITTED_B64URL,
      suiObjectId: '0xobj',
      endEpoch: 42,
      walCostMist: undefined,
    }),
    fetchBlobFromAggregator: jest.fn().mockResolvedValue(Buffer.from('recovered-bytes')),
    // Mirrors WalrusService.resolveStoreEpochs with a cap of 53: committed epochs
    // are used as-is, a missing value falls back to the legacy default of 5.
    resolveStoreEpochs: jest.fn(async (committed?: number) => {
      if (committed === undefined || committed === null) {
        return { ok: true, epochs: 5, source: 'legacy_default' };
      }
      if (committed > 53) return { ok: false, reason: `committed ${committed} exceed the max 53` };
      return { ok: true, epochs: committed, source: 'committed' };
    }),
  };
  const ingest = { ingest: jest.fn().mockResolvedValue({ ok: true, intentId: '0xintent' }) };
  const sui = {
    executeStore: jest.fn().mockResolvedValue('0xstore'),
    getClient: () => ({ core: { waitForTransaction: jest.fn().mockResolvedValue(undefined) } }),
    getAddress: () => '0xrelayer',
    getLzPackageId: () => '0xpkg',
  };
  const suiLz = {
    quoteLzFee: jest.fn().mockResolvedValue(1000n),
    readCommittedStorageEpochs: jest.fn().mockRejectedValue(new Error('not on chain')),
    lzSendProof: jest.fn().mockResolvedValue('0xlz'),
  };
  const evm = {
    getBlockNumber: jest.fn().mockResolvedValue(1),
    bootstrapBlockNumber: jest.fn().mockResolvedValue(1),
    confirmExecution: jest.fn().mockResolvedValue('0xevm'),
  };
  const solana = {
    canConfirm: () => true,
    confirmExecution: jest.fn().mockResolvedValue('solsig'),
  };
  const walTopUp = { ensureWal: jest.fn().mockResolvedValue(undefined) };
  const metrics = {
    recordIntentProcessed: jest.fn(),
    observeWalrusUpload: jest.fn(),
    observeProcessingLatency: jest.fn(),
    observeComputeLatency: jest.fn(),
    recordWalStorageCost: jest.fn(),
    recordLzSend: jest.fn(),
    recordReturnMode: jest.fn(),
    recordDeadLetter: jest.fn(),
    recordStoreBlocked: jest.fn(),
    recordLateReceived: jest.fn(),
  };
  const lifecycle = {
    getCommitment: jest.fn().mockResolvedValue({
      intentId: '0xintent',
      committedBlobId: COMMITTED_HEX,
      size: 5,
      deadline: Date.now() + 60_000,
      sender: '0xsender',
      status: 'submitted',
    }),
    recordHop: jest.fn().mockResolvedValue(undefined),
  };
  const errorReporter = { captureException: jest.fn() };
  const suiCheckpoint = {
    setOnEventCallback: jest.fn(),
    startStreaming: jest.fn(),
    stop: jest.fn(),
  };
  const cfg: Record<string, number> = {
    SOLANA_SRC_EID,
    STORE_CONCURRENCY: 4,
    MAX_STORE_ATTEMPTS: 8,
    RETURN_MAX_ATTEMPTS: 20,
    STORE_ATTEMPT_TIMEOUT_MS: 120_000,
    STORE_BACKOFF_BASE_MS: 2000,
    STORE_BACKOFF_CAP_MS: 300_000,
    SHUTDOWN_DRAIN_MS: 30_000,
    ...cfgOverrides,
  };
  const config = {
    // Mirror ConfigService.get(key, default): fall back to the default when unset.
    get: jest.fn((k: string, d?: unknown) => cfg[k] ?? d),
    // Mirror ConfigService.getOrThrow over the schema-applied testnet preset.
    getOrThrow: jest.fn((k: string) => {
      const preset: Record<string, unknown> = {
        EVM_DST_EID: 40161,
        BREAK_EVEN_GUARD_ENABLED: 'false',
        QUOTE_RETURN_LZ_FEE_MIST: '1760000000',
      };
      const v = cfg[k] ?? preset[k];
      if (v === undefined) throw new Error(`missing ${k}`);
      return v;
    }),
  };
  const proc = new IntentProcessor(
    evm as never,
    sui as never,
    suiCheckpoint as never,
    suiLz as never,
    solana as never,
    walrus as never,
    walTopUp as never,
    config as never,
    metrics as never,
    lifecycle as never,
    errorReporter as never,
    staged as never,
    ingest as never,
    undefined as never, // waker
    (guardDeps.breakEven ?? undefined) as never,
    (guardDeps.reconciler ?? undefined) as never,
    (guardDeps.escrowReader ?? undefined) as never,
    (guardDeps.ledger ?? undefined) as never,
  );
  return { proc, staged, walrus, sui, suiLz, evm, solana, metrics, lifecycle, ingest };
}

describe('IntentProcessor durable queue', () => {
  it('onReceived durably records the event with seconds->ms deadline and hex blob id', async () => {
    const { proc, staged } = build();
    await proc.onReceived({
      intentId: '0xintent',
      deliveryDigest: '0xdeliver',
      committedBlobId: BigInt(COMMITTED_HEX).toString(), // u256 decimal
      size: 5,
      encodingType: 0,
      storageEpochs: 5,
      deadline: 1_700_000_000n, // seconds
      srcEid: 40161,
      nonce: 1n,
    } as never);

    // Event-driven wake: IntentReceived schedules a prompt drain rather than
    // waiting out the poll interval.
    await new Promise((r) => setImmediate(r));
    expect(staged.drainDue).toHaveBeenCalled();

    expect(staged.markReceived).toHaveBeenCalledWith('0xintent', {
      srcEid: 40161,
      committedBlobId: COMMITTED_HEX,
      deadline: 1_700_000_000_000, // ms
      deliveryDigest: '0xdeliver',
      storageEpochs: 5,
    });
  });

  const LATE_EVENT = {
    intentId: '0xlate',
    committedBlobId: BigInt(COMMITTED_HEX).toString(),
    size: 5,
    encodingType: 0,
    storageEpochs: 5,
    deadline: 1_700_000_000n,
    srcEid: 40161,
    nonce: 1n,
  } as never;

  it('warns and counts a late IntentReceived that lands on an expired row (#494)', async () => {
    const { proc, staged, metrics } = build();
    staged.markReceived.mockResolvedValueOnce({ recorded: false, state: 'expired' });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    await proc.onReceived(LATE_EVENT);

    expect(metrics.recordLateReceived).toHaveBeenCalledWith('expired');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('0xlate'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('expired'));
    warn.mockRestore();
  });

  it('counts a backfilled IntentReceived on a done row without warning', async () => {
    const { proc, staged, metrics } = build();
    staged.markReceived.mockResolvedValueOnce({ recorded: false, state: 'done' });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    await proc.onReceived(LATE_EVENT);

    expect(metrics.recordLateReceived).toHaveBeenCalledWith('done');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('recovers missing bytes by re-fetching the committed blob from Walrus', async () => {
    const { proc, staged, walrus, ingest } = build();
    staged.claimForByteRecovery.mockResolvedValueOnce([
      { intentId: '0xintent', committedBlobId: COMMITTED_HEX },
    ]);

    await proc.recoverMissingBytes();

    // Backs off first (so a persistent miss can't hot-loop), then fetches the
    // committed blob straight from Walrus and feeds it through ingest.
    expect(staged.rescheduleByteRecovery).toHaveBeenCalledWith('0xintent', expect.any(Number));
    expect(walrus.fetchBlobFromAggregator).toHaveBeenCalledTimes(1);
    expect(ingest.ingest).toHaveBeenCalledWith('0xintent', Buffer.from('recovered-bytes'));
  });

  it('stores a ready row end to end: upload -> execute_store -> return -> done', async () => {
    const { proc, staged, walrus, sui, suiLz, lifecycle } = build([
      makeRow({ deliveryDigest: '0xdeliver' }),
    ]);
    await proc.tick();

    // The "received" hop carries the Sui delivery digest so the feed can link it.
    expect(lifecycle.recordHop).toHaveBeenCalledWith(
      '0xintent',
      'received',
      expect.objectContaining({ txHash: '0xdeliver' }),
    );
    expect(walrus.upload).toHaveBeenCalledTimes(1);
    expect(staged.persistUpload).toHaveBeenCalledWith('0xintent', {
      walrusObjectId: '0xobj',
      walrusBlobId: COMMITTED_B64URL,
      endEpoch: 42,
    });
    expect(sui.executeStore).toHaveBeenCalledTimes(1);
    expect(staged.persistStore).toHaveBeenCalledWith('0xintent', '0xstore');
    expect(staged.freeBytes).toHaveBeenCalledWith('0xintent');
    expect(suiLz.lzSendProof).toHaveBeenCalledTimes(1);
    expect(staged.markReturned).toHaveBeenCalledWith('0xintent');
    expect(staged.markDone).toHaveBeenCalledWith('0xintent');
  });

  describe('durable ops ledger', () => {
    const makeLedger = () => ({ recordCompletedStore: jest.fn().mockResolvedValue(true) });

    it('records the completed store right after execute_store, before the return leg', async () => {
      const ledger = makeLedger();
      const { proc, sui, suiLz } = build([makeRow({ appId: 'my-dapp' })], {}, { ledger });
      await proc.tick();

      expect(ledger.recordCompletedStore).toHaveBeenCalledTimes(1);
      const done = ledger.recordCompletedStore.mock.calls[0][0];
      expect(done).toEqual(
        expect.objectContaining({
          sender: '0xsender',
          committedBlobId: COMMITTED_HEX,
          walrusBlobId: COMMITTED_B64URL,
          walrusObjectId: '0xobj',
          endEpoch: 42,
          storeDigest: '0xstore',
        }),
      );
      expect(done.row.appId).toBe('my-dapp');
      const ledgerOrder = ledger.recordCompletedStore.mock.invocationCallOrder[0];
      expect(ledgerOrder).toBeGreaterThan(sui.executeStore.mock.invocationCallOrder[0]);
      expect(ledgerOrder).toBeLessThan(suiLz.lzSendProof.mock.invocationCallOrder[0]);
    });

    it('does not re-record on a return-leg retry of an already-ledgered row', async () => {
      const ledger = makeLedger();
      const { proc, staged } = build(
        [
          makeRow({
            walrusObjectId: '0xobj',
            walrusBlobId: COMMITTED_B64URL,
            endEpoch: 42,
            storeDigest: '0xstore',
            ledgered: true,
          }),
        ],
        {},
        { ledger },
      );
      await proc.tick();
      expect(ledger.recordCompletedStore).not.toHaveBeenCalled();
      expect(staged.markDone).toHaveBeenCalledWith('0xintent');
    });

    it('a ledger that reports failure never fails the store', async () => {
      const ledger = { recordCompletedStore: jest.fn().mockResolvedValue(false) };
      const { proc, staged } = build([makeRow()], {}, { ledger });
      await proc.tick();
      expect(staged.markDone).toHaveBeenCalledWith('0xintent');
      expect(staged.reschedule).not.toHaveBeenCalled();
    });

    it('never records a store that did not complete', async () => {
      const ledger = makeLedger();
      const { proc, sui } = build([makeRow()], {}, { ledger });
      sui.executeStore.mockRejectedValueOnce(new Error('sui down'));
      await proc.tick();
      expect(ledger.recordCompletedStore).not.toHaveBeenCalled();
    });
  });

  it('break-even guard skips the WAL spend when escrow does not cover cost', async () => {
    const breakEven = {
      check: jest.fn().mockResolvedValue({
        proceed: false,
        reason: 'escrow below cost + margin',
        escrowUsd: 1.0,
        costUsd: 1.5,
        requiredUsd: 1.65,
        marginUsd: -0.5,
        marginRatio: -0.33,
      }),
    };
    const reconciler = { recordSkip: jest.fn(), recordCompletion: jest.fn() };
    const escrowReader = {
      getEscrow: jest
        .fn()
        .mockResolvedValue({ escrowNative: 400_000_000_000_000n, originToken: 'ETH' }),
    };
    const { proc, staged, walrus } = build(
      [makeRow()],
      { BREAK_EVEN_GUARD_ENABLED: 'true' },
      { breakEven, reconciler, escrowReader },
    );

    await proc.tick();

    expect(escrowReader.getEscrow).toHaveBeenCalledWith('0xintent', 40161);
    expect(breakEven.check).toHaveBeenCalled();
    // No WAL spent; the row is settled without a store and the skip is booked.
    expect(walrus.upload).not.toHaveBeenCalled();
    expect(staged.markDead).toHaveBeenCalledWith('0xintent', expect.stringContaining('break-even'));
    expect(reconciler.recordSkip).toHaveBeenCalledWith('0xintent', 'escrow below cost + margin');
    expect(reconciler.recordCompletion).not.toHaveBeenCalled();
  });

  it('break-even guard proceeds and books the per-intent P&L on completion', async () => {
    const breakEven = {
      check: jest.fn().mockResolvedValue({
        proceed: true,
        reason: 'ok',
        escrowUsd: 2.05,
        costUsd: 1.42,
        requiredUsd: 1.56,
        marginUsd: 0.63,
        marginRatio: 0.44,
      }),
    };
    const reconciler = { recordSkip: jest.fn(), recordCompletion: jest.fn() };
    const escrowReader = {
      getEscrow: jest
        .fn()
        .mockResolvedValue({ escrowNative: 800_000_000_000_000n, originToken: 'ETH' }),
    };
    const { proc, staged, walrus } = build(
      [makeRow()],
      { BREAK_EVEN_GUARD_ENABLED: 'true' },
      { breakEven, reconciler, escrowReader },
    );

    await proc.tick();

    expect(walrus.upload).toHaveBeenCalledTimes(1);
    expect(staged.markDone).toHaveBeenCalledWith('0xintent');
    expect(reconciler.recordCompletion).toHaveBeenCalledWith('0xintent', {
      collectedUsd: 2.05,
      spentUsd: 1.42,
    });
  });

  it('leaves the store path unchanged when the break-even guard is disabled', async () => {
    const breakEven = { check: jest.fn() };
    const escrowReader = { getEscrow: jest.fn() };
    const { proc, walrus } = build([makeRow()], {}, { breakEven, escrowReader });

    await proc.tick();

    // Guard is off by default: neither the reader nor the guard is consulted.
    expect(escrowReader.getEscrow).not.toHaveBeenCalled();
    expect(breakEven.check).not.toHaveBeenCalled();
    expect(walrus.upload).toHaveBeenCalledTimes(1);
  });

  it('stores for the committed storage epochs, not the global default', async () => {
    const { proc, walrus } = build([makeRow({ storageEpochs: 12 })]);
    await proc.tick();

    expect(walrus.resolveStoreEpochs).toHaveBeenCalledWith(12);
    expect(walrus.upload).toHaveBeenCalledWith(expect.any(Buffer), 12, expect.anything());
  });

  it('prices the break-even guard for the same epochs the store uses', async () => {
    const breakEven = {
      check: jest.fn().mockResolvedValue({
        proceed: true,
        reason: 'ok',
        escrowUsd: 2,
        costUsd: 1,
        requiredUsd: 1.1,
        marginUsd: 1,
        marginRatio: 1,
      }),
    };
    const reconciler = { recordSkip: jest.fn(), recordCompletion: jest.fn() };
    const escrowReader = {
      getEscrow: jest.fn().mockResolvedValue({ escrowNative: 1n, originToken: 'ETH' }),
    };
    const { proc, walrus } = build(
      [makeRow({ storageEpochs: 20 })],
      { BREAK_EVEN_GUARD_ENABLED: 'true' },
      { breakEven, reconciler, escrowReader },
    );
    await proc.tick();

    expect(breakEven.check).toHaveBeenCalledWith(expect.objectContaining({ epochs: 20 }));
    expect(walrus.upload).toHaveBeenCalledWith(expect.any(Buffer), 20, expect.anything());
    // The reconciler books the P&L from that same-epochs guard cost.
    expect(reconciler.recordCompletion).toHaveBeenCalledWith('0xintent', {
      collectedUsd: 2,
      spentUsd: 1,
    });
  });

  it('dead-letters an over-max commitment before any spend instead of shortening it', async () => {
    const breakEven = { check: jest.fn() };
    const reconciler = { recordSkip: jest.fn(), recordCompletion: jest.fn() };
    const escrowReader = { getEscrow: jest.fn() };
    const { proc, staged, walrus, sui } = build(
      [makeRow({ storageEpochs: 54 })],
      { BREAK_EVEN_GUARD_ENABLED: 'true' },
      { breakEven, reconciler, escrowReader },
    );
    await proc.tick();

    expect(walrus.upload).not.toHaveBeenCalled();
    expect(sui.executeStore).not.toHaveBeenCalled();
    expect(breakEven.check).not.toHaveBeenCalled();
    expect(staged.markDead).toHaveBeenCalledWith(
      '0xintent',
      expect.stringContaining('storage epochs rejected'),
    );
    expect(reconciler.recordSkip).toHaveBeenCalledWith('0xintent', expect.any(String));
  });

  it('falls back to the legacy default only when the row has no committed epochs', async () => {
    const { proc, walrus } = build([makeRow({ storageEpochs: undefined })]);
    await proc.tick();

    expect(walrus.resolveStoreEpochs).toHaveBeenCalledWith(undefined);
    expect(walrus.upload).toHaveBeenCalledWith(expect.any(Buffer), 5, expect.anything());
  });

  it('reads the committed epochs from Sui for a row recorded before they were persisted', async () => {
    const { proc, walrus, suiLz } = build([makeRow({ storageEpochs: undefined })]);
    suiLz.readCommittedStorageEpochs.mockResolvedValueOnce(12);
    await proc.tick();

    expect(suiLz.readCommittedStorageEpochs).toHaveBeenCalledWith('0xintent');
    expect(walrus.resolveStoreEpochs).toHaveBeenCalledWith(12);
    expect(walrus.upload).toHaveBeenCalledWith(expect.any(Buffer), 12, expect.anything());
  });

  it('never dead-letters an already uploaded row when the epoch cap moved', async () => {
    const { proc, staged, walrus } = build([
      makeRow({ walrusObjectId: '0xobj', walrusBlobId: COMMITTED_B64URL, endEpoch: 42 }),
    ]);
    walrus.resolveStoreEpochs.mockResolvedValueOnce({ ok: false, reason: 'cap moved' });
    await proc.tick();

    expect(walrus.upload).not.toHaveBeenCalled();
    expect(staged.markDead).not.toHaveBeenCalled();
  });

  it('counts a return settled over the LayerZero proof path as mode=proof', async () => {
    const { proc, suiLz, evm, metrics } = build([makeRow()]);
    await proc.tick();

    expect(suiLz.lzSendProof).toHaveBeenCalledTimes(1);
    expect(evm.confirmExecution).not.toHaveBeenCalled();
    expect(metrics.recordReturnMode).toHaveBeenCalledWith('proof');
    expect(metrics.recordReturnMode).not.toHaveBeenCalledWith('fallback');
  });

  it('counts a return settled via the confirmExecution fallback as mode=fallback', async () => {
    const { proc, staged, suiLz, evm, metrics } = build([makeRow()]);
    // LZ send path is unavailable -> the owner-gated confirmExecution fallback
    // settles the return leg (the current known state until #337 lands).
    suiLz.lzSendProof.mockRejectedValue(new Error('lz down'));
    await proc.tick();

    expect(evm.confirmExecution).toHaveBeenCalledTimes(1);
    expect(metrics.recordReturnMode).toHaveBeenCalledWith('fallback');
    expect(metrics.recordReturnMode).not.toHaveBeenCalledWith('proof');
    expect(staged.markDone).toHaveBeenCalledWith('0xintent');
  });

  it('records no return mode when both return paths fail', async () => {
    const { proc, suiLz, evm, metrics } = build([makeRow()]);
    suiLz.lzSendProof.mockRejectedValue(new Error('lz down'));
    evm.confirmExecution.mockRejectedValue(new Error('evm down'));
    await proc.tick();

    // Nothing settled, so neither mode counts (the retry will count it later).
    expect(metrics.recordReturnMode).not.toHaveBeenCalled();
  });

  it('is idempotent: a row with a prior upload + store never re-uploads or re-records', async () => {
    const { proc, staged, walrus, sui } = build([
      makeRow({
        walrusObjectId: '0xobj',
        walrusBlobId: 'wblob',
        endEpoch: 42,
        storeDigest: '0xprev',
      }),
    ]);
    await proc.tick();

    expect(walrus.upload).not.toHaveBeenCalled(); // no double WAL spend
    expect(sui.executeStore).not.toHaveBeenCalled(); // no re-record
    expect(staged.freeBytes).toHaveBeenCalledWith('0xintent');
    expect(staged.markDone).toHaveBeenCalledWith('0xintent');
  });

  it('skips the return leg for an already-returned row but still settles it', async () => {
    const { proc, staged, suiLz } = build([
      makeRow({
        walrusObjectId: '0xobj',
        walrusBlobId: 'wblob',
        endEpoch: 42,
        storeDigest: '0xprev',
        returned: true,
      }),
    ]);
    await proc.tick();

    expect(suiLz.lzSendProof).not.toHaveBeenCalled();
    expect(staged.markReturned).not.toHaveBeenCalled();
    expect(staged.markDone).toHaveBeenCalledWith('0xintent');
  });

  // #434: bytes are freed after execute_store, so a failed return leg leaves a
  // byte-less but uploaded row. It must still be claimed and its return retried.
  it('retries the return leg of a stored row whose bytes were already freed', async () => {
    const { proc, staged, walrus, sui, suiLz } = build([
      makeRow({
        hasBytes: false,
        walrusObjectId: '0xobj',
        walrusBlobId: 'wblob',
        endEpoch: 42,
        storeDigest: '0xprev',
        attempts: 1,
      }),
    ]);
    await proc.tick();

    expect(walrus.upload).not.toHaveBeenCalled();
    expect(sui.executeStore).not.toHaveBeenCalled();
    expect(suiLz.lzSendProof).toHaveBeenCalled();
    expect(staged.markReturned).toHaveBeenCalledWith('0xintent');
    expect(staged.markDone).toHaveBeenCalledWith('0xintent');
  });

  it('does not re-run the break-even guard once the WAL is spent', async () => {
    const breakEven = { check: jest.fn() };
    const escrowReader = { getEscrow: jest.fn() };
    const { proc, staged } = build(
      [
        makeRow({
          hasBytes: false,
          walrusObjectId: '0xobj',
          walrusBlobId: 'wblob',
          endEpoch: 42,
          storeDigest: '0xprev',
        }),
      ],
      { BREAK_EVEN_GUARD_ENABLED: 'true' },
      {
        breakEven,
        reconciler: { recordSkip: jest.fn(), recordCompletion: jest.fn() },
        escrowReader,
      },
    );
    await proc.tick();

    expect(breakEven.check).not.toHaveBeenCalled();
    expect(staged.markDead).not.toHaveBeenCalled();
    expect(staged.markDone).toHaveBeenCalledWith('0xintent');
  });

  it('dead-letters a blob-id mismatch without spending WAL', async () => {
    const { proc, staged, walrus } = build([makeRow({ blobId: OTHER_B64URL })]);
    await proc.tick();

    expect(staged.markDead).toHaveBeenCalledWith(
      '0xintent',
      expect.stringContaining('does not match'),
    );
    expect(walrus.upload).not.toHaveBeenCalled();
    expect(staged.markDone).not.toHaveBeenCalled();
  });

  it('skips a row whose committed sender is not known yet (not ready)', async () => {
    const { proc, staged, walrus, lifecycle } = build([makeRow()]);
    lifecycle.getCommitment.mockResolvedValue({ sender: undefined });
    await proc.tick();

    expect(walrus.upload).not.toHaveBeenCalled();
    expect(staged.markDone).not.toHaveBeenCalled();
  });

  it('skips rows without bytes or without the received event', async () => {
    const { proc, walrus } = build([
      makeRow({ intentId: '0xa', hasBytes: false }),
      makeRow({ intentId: '0xb', received: false }),
    ]);
    await proc.tick();
    expect(walrus.upload).not.toHaveBeenCalled();
  });

  // #271: an upload accepted AFTER IntentReceived must still get stored. In the
  // durable queue this is inherent - the received-but-no-bytes row stays due
  // (its next_attempt_at is never advanced), so the tick keeps polling it and
  // stores it the moment the late bytes land. This locks that ordering in.
  it('stores an intent whose bytes arrive after IntentReceived (late ingest)', async () => {
    const { proc, staged, walrus, sui } = build();

    // Tick 1: IntentReceived has fired but the out-of-band upload has not landed.
    staged.drainDue.mockResolvedValueOnce([makeRow({ hasBytes: false })]);
    await proc.tick();
    expect(walrus.upload).not.toHaveBeenCalled(); // nothing to store yet

    // The late upload lands (ingest -> upsertBytes); the same row is now ready.
    staged.drainDue.mockResolvedValueOnce([makeRow({ hasBytes: true })]);
    await proc.tick();

    // Tick 2 stores it end to end, no stall.
    expect(walrus.upload).toHaveBeenCalledTimes(1);
    expect(sui.executeStore).toHaveBeenCalledTimes(1);
    expect(staged.markDone).toHaveBeenCalledWith('0xintent');
  });

  it('bounds concurrency to STORE_CONCURRENCY per tick', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => makeRow({ intentId: `0x${i}` }));
    const { proc, staged, walrus } = build(rows);
    await proc.tick();

    // Default STORE_CONCURRENCY is 4 -> at most 4 stored this tick.
    expect(walrus.upload).toHaveBeenCalledTimes(4);
    expect(staged.markDone).toHaveBeenCalledTimes(4);
  });

  it('reschedules with exponential backoff on a transient failure', async () => {
    const { proc, staged, walrus } = build([makeRow({ attempts: 2 })]);
    walrus.upload.mockRejectedValue(new Error('walrus down'));
    const now = Date.now();
    await proc.tick();

    expect(staged.reschedule).toHaveBeenCalledTimes(1);
    const [id, attempts, nextAt, err] = staged.reschedule.mock.calls[0];
    expect(id).toBe('0xintent');
    expect(attempts).toBe(3); // 2 + 1
    expect(nextAt).toBeGreaterThanOrEqual(now + 16_000); // base 2000 * 2^3
    expect(err).toContain('walrus down');
    expect(staged.markDone).not.toHaveBeenCalled();
  });

  it('dead-letters a pre-store failure once attempts are exhausted', async () => {
    const { proc, staged, metrics, walrus } = build([makeRow({ attempts: 2 })], {
      MAX_STORE_ATTEMPTS: 3,
    });
    walrus.upload.mockRejectedValue(new Error('walrus down'));
    await proc.tick();

    expect(staged.markDead).toHaveBeenCalledWith(
      '0xintent',
      expect.stringContaining('attempts exhausted'),
    );
    expect(metrics.recordDeadLetter).toHaveBeenCalledWith('pre_store');
    expect(staged.reschedule).not.toHaveBeenCalled(); // dead, not rescheduled
  });

  describe('operator funding faults (#523)', () => {
    const GAS_ERR =
      'Unable to perform gas selection due to insufficient SUI balance (in address balance ' +
      'or coins) for account 0xrelayer to satisfy required budget 4975277.';

    it('never dead-letters an insufficient-gas error at max attempts, then stores once funded', async () => {
      // attempts + 1 >= MAX_STORE_ATTEMPTS: a genuine fault would dead-letter here.
      const { proc, staged, metrics, sui } = build([makeRow({ attempts: 7 })], {
        MAX_STORE_ATTEMPTS: 8,
      });
      sui.executeStore.mockRejectedValue(new Error(GAS_ERR));
      const now = Date.now();
      await proc.tick();
      await proc.tick();

      // Row kept (bytes intact), attempt not consumed, backed off, metric raised.
      expect(staged.markDead).not.toHaveBeenCalled();
      expect(staged.freeBytes).not.toHaveBeenCalled();
      expect(metrics.recordDeadLetter).not.toHaveBeenCalled();
      expect(staged.reschedule).toHaveBeenCalledTimes(2);
      const [id, attempts, nextAt, lastErr] = staged.reschedule.mock.calls[0];
      expect(id).toBe('0xintent');
      expect(attempts).toBe(7); // unchanged
      expect(nextAt).toBeGreaterThan(now);
      expect(lastErr).toContain('gas selection');
      expect(metrics.recordStoreBlocked).toHaveBeenCalledWith('insufficient_gas');

      // Wallet funded: the same row now stores end to end.
      sui.executeStore.mockResolvedValue('0xstore');
      await proc.tick();
      expect(staged.markDone).toHaveBeenCalledWith('0xintent');
      expect(staged.markDead).not.toHaveBeenCalled();
    });

    it('treats an insufficient-WAL storage payment the same way', async () => {
      const { proc, staged, metrics, walrus } = build([makeRow({ attempts: 2 })], {
        MAX_STORE_ATTEMPTS: 3,
      });
      walrus.upload.mockRejectedValue(
        new Error('Insufficient balance of 0xabc::wal::WAL for owner 0xrelayer. Required: 9'),
      );
      await proc.tick();

      expect(staged.markDead).not.toHaveBeenCalled();
      expect(staged.reschedule.mock.calls[0][1]).toBe(2);
      expect(metrics.recordStoreBlocked).toHaveBeenCalledWith('insufficient_wal');
    });

    it('never caps the return leg on an insufficient-gas error', async () => {
      const { proc, staged, metrics, suiLz, evm } = build([makeRow({ attempts: 1 })], {
        RETURN_MAX_ATTEMPTS: 2,
      });
      suiLz.lzSendProof.mockRejectedValue(new Error(GAS_ERR));
      evm.confirmExecution.mockRejectedValue(new Error(GAS_ERR));
      await proc.tick();

      expect(staged.markDead).not.toHaveBeenCalled();
      expect(staged.reschedule.mock.calls[0][1]).toBe(1);
      expect(metrics.recordStoreBlocked).toHaveBeenCalledWith('insufficient_gas');
    });
  });

  describe('Walrus outages (#568)', () => {
    const outage = () =>
      new WalrusUnavailableError(
        Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        }),
      );

    it('never dead-letters at max attempts, retries on the outage delay, then stores', async () => {
      const { proc, staged, metrics, walrus } = build([makeRow({ attempts: 7 })], {
        MAX_STORE_ATTEMPTS: 8,
        STORE_WALRUS_OUTAGE_BACKOFF_MS: 60000,
      });
      walrus.upload.mockRejectedValueOnce(outage());
      const before = Date.now();
      await proc.tick();

      expect(staged.markDead).not.toHaveBeenCalled();
      expect(staged.freeBytes).not.toHaveBeenCalled();
      expect(metrics.recordDeadLetter).not.toHaveBeenCalled();
      const [id, attempts, nextAt, lastErr] = staged.reschedule.mock.calls[0];
      expect(id).toBe('0xintent');
      expect(attempts).toBe(7); // not consumed
      expect(nextAt).toBeGreaterThanOrEqual(before + 60000);
      expect(lastErr).toContain('Walrus unavailable');
      expect(metrics.recordStoreBlocked).toHaveBeenCalledWith('walrus_unavailable');

      // Walrus is back: the same row stores end to end.
      await proc.tick();
      expect(staged.markDone).toHaveBeenCalledWith('0xintent');
    });

    it('passes the saved checkpoint to the upload and persists new ones', async () => {
      const saved = '{"step":"registered","blobObjectId":"0xreg"}';
      const { proc, staged, walrus } = build([makeRow({ walrusResume: saved })]);
      await proc.tick();

      const checkpoint = walrus.upload.mock.calls[0][2];
      expect(checkpoint.resume).toBe(saved);
      await checkpoint.save('{"step":"uploaded"}');
      expect(staged.persistWalrusResume).toHaveBeenCalledWith('0xintent', '{"step":"uploaded"}');
    });

    it('still counts and dead-letters an ordinary upload failure', async () => {
      const { proc, staged, metrics, walrus } = build([makeRow({ attempts: 7 })], {
        MAX_STORE_ATTEMPTS: 8,
      });
      walrus.upload.mockRejectedValueOnce(new Error('blob encoding failed'));
      await proc.tick();

      expect(staged.markDead).toHaveBeenCalled();
      expect(metrics.recordDeadLetter).toHaveBeenCalledWith('pre_store');
      expect(metrics.recordStoreBlocked).not.toHaveBeenCalled();
    });
  });

  it('retries a post-store (return-leg) failure without dead-lettering the storage', async () => {
    const { proc, staged, metrics, suiLz, evm } = build([makeRow()]);
    // Both the LZ send and the confirmExecution fallback fail -> return leg throws.
    suiLz.lzSendProof.mockRejectedValue(new Error('lz down'));
    evm.confirmExecution.mockRejectedValue(new Error('evm down'));
    await proc.tick();

    // Blob was stored (upload + execute persisted, bytes freed) before the failure.
    expect(staged.persistStore).toHaveBeenCalled();
    expect(staged.freeBytes).toHaveBeenCalledWith('0xintent');
    // Return leg retries; storage is never dead-lettered.
    expect(staged.reschedule).toHaveBeenCalledTimes(1);
    expect(staged.markDead).not.toHaveBeenCalled();
    expect(metrics.recordDeadLetter).not.toHaveBeenCalled();
  });

  it('caps the return leg once it exceeds its budget (stops re-minting nonces)', async () => {
    const { proc, staged, metrics, suiLz, evm } = build([makeRow({ attempts: 1 })], {
      RETURN_MAX_ATTEMPTS: 2,
    });
    suiLz.lzSendProof.mockRejectedValue(new Error('lz down'));
    evm.confirmExecution.mockRejectedValue(new Error('evm down'));
    await proc.tick();

    // Past the cap we stop rescheduling (which would re-send lz_send_proof and
    // mint another orphaned return nonce) and dead-letter the RETURN only.
    expect(staged.reschedule).not.toHaveBeenCalled();
    expect(staged.markDead).toHaveBeenCalledWith('0xintent', expect.stringContaining('capped'));
    expect(metrics.recordDeadLetter).toHaveBeenCalledWith('return');
  });

  it('aborts a hung store at the attempt timeout and reschedules', async () => {
    const { proc, staged, walrus } = build([makeRow()], { STORE_ATTEMPT_TIMEOUT_MS: 20 });
    // Upload hangs well past the 20ms timeout.
    walrus.upload.mockReturnValue(
      new Promise((res) =>
        setTimeout(
          () =>
            res({
              blobId: COMMITTED_B64URL,
              suiObjectId: '0xobj',
              endEpoch: 42,
              walCostMist: undefined,
            }),
          200,
        ),
      ),
    );
    await proc.tick();

    expect(staged.reschedule).toHaveBeenCalledTimes(1);
    expect(staged.reschedule.mock.calls[0][3]).toContain('exceeded');
    // Let the hung upload settle so it releases the in-process slot cleanly.
    await new Promise((r) => setTimeout(r, 250));
  });

  it('routes a Solana-origin intent through the genuine LZ send (proof to Solana), not confirm_execution', async () => {
    const { proc, solana, suiLz, lifecycle } = build([makeRow({ srcEid: SOLANA_SRC_EID })]);
    await proc.tick();

    // The return goes over a real LayerZero send to the Solana eid (40168); the
    // self-operated solana-return worker then runs lz_receive to release escrow.
    expect(suiLz.lzSendProof).toHaveBeenCalledTimes(1);
    expect(suiLz.lzSendProof.mock.calls[0][3]).toBe(SOLANA_SRC_EID);
    expect(solana.confirmExecution).not.toHaveBeenCalled();
    // Release + executed happen out-of-band via the worker, so on the happy path
    // the relayer records only proof_sent (no Solana lifecycle watcher here).
    expect(lifecycle.recordHop).toHaveBeenCalledWith(
      '0xintent',
      'proof_sent',
      expect.objectContaining({ txHash: '0xlz' }),
    );
  });

  it('falls back to the non-releasing confirm_execution when the Solana LZ send is unavailable', async () => {
    const { proc, solana, suiLz, lifecycle } = build([makeRow({ srcEid: SOLANA_SRC_EID })]);
    suiLz.lzSendProof.mockRejectedValue(new Error('lz down'));
    await proc.tick();

    expect(solana.confirmExecution).toHaveBeenCalledTimes(1);
    // The fallback records both hops (no Solana watcher), so the feed does not hang.
    expect(lifecycle.recordHop).toHaveBeenCalledWith(
      '0xintent',
      'confirmed',
      expect.objectContaining({ txHash: 'solsig' }),
    );
  });

  it('reuses a persisted upload after a crash (retry runs execute_store, no re-spend)', async () => {
    const { proc, staged, walrus, sui } = build([
      makeRow({ walrusObjectId: '0xobj', walrusBlobId: 'wblob', endEpoch: 42 }),
    ]);
    await proc.tick();

    expect(walrus.upload).not.toHaveBeenCalled();
    expect(sui.executeStore).toHaveBeenCalledTimes(1);
    expect(staged.markDone).toHaveBeenCalledWith('0xintent');
  });

  it('is inert when the durable queue is disabled (staged null)', async () => {
    const { proc } = build();
    (proc as unknown as { staged: null }).staged = null;
    await expect(proc.tick()).resolves.toBeUndefined();
  });

  it('graceful shutdown drains promptly when nothing is in flight', async () => {
    const { proc } = build();
    const start = Date.now();
    await proc.onModuleDestroy();
    // No in-flight store -> returns without waiting out the drain budget.
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it('graceful shutdown gives up at SHUTDOWN_DRAIN_MS if a store never settles', async () => {
    const { proc } = build([], { SHUTDOWN_DRAIN_MS: 150 });
    // Pin a fake in-flight store so the drain loop never sees inProcess empty.
    (proc as unknown as { inProcess: Set<string> }).inProcess.add('0xstuck');
    const start = Date.now();
    await proc.onModuleDestroy();
    const elapsed = Date.now() - start;
    // Waited out the budget (not forever) then exited.
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(2_000);
  });
});
