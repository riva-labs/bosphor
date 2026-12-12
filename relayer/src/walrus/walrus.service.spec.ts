import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { NotEnoughBlobConfirmationsError } from '@mysten/walrus';
import { WalrusService, WalrusUnavailableError, isWalrusOutage } from './walrus.service';
import { SuiService } from '../chain/sui/sui.service';

describe('WalrusService', () => {
  let service: WalrusService;
  let mockSui: Partial<SuiService>;
  let mockWriteBlob: jest.Mock;
  let mockReset: jest.Mock;
  let mockSystemState: jest.Mock;
  let mockConfigGet: jest.Mock;
  let mockGetBlobObject: jest.Mock;

  beforeEach(async () => {
    mockWriteBlob = jest.fn();
    mockReset = jest.fn();
    // Default: no system state available -> cost is unknown (undefined), never a
    // fabricated zero. The cost-population test overrides this with live prices.
    mockSystemState = jest.fn().mockRejectedValue(new Error('no system state in test'));
    mockConfigGet = jest.fn((_key: string, defaultValue?: any) => defaultValue);
    mockGetBlobObject = jest.fn();

    mockSui = {
      getAddress: jest.fn().mockReturnValue('0xrelayeraddr'),
      getWalrusClient: jest.fn().mockReturnValue({
        walrus: {
          writeBlob: mockWriteBlob,
          reset: mockReset,
          systemState: mockSystemState,
          getBlobObject: mockGetBlobObject,
        },
      }),
      getSigner: jest.fn().mockReturnValue('mock-signer'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WalrusService,
        { provide: SuiService, useValue: mockSui },
        {
          provide: ConfigService,
          useValue: { get: mockConfigGet },
        },
      ],
    })
      .setLogger({ log() {}, error() {}, warn() {}, debug() {}, verbose() {}, fatal() {} })
      .compile();

    service = module.get<WalrusService>(WalrusService);
    service.onModuleInit();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('upload', () => {
    it('should call writeBlob and map result to WalrusBlobInfo', async () => {
      mockWriteBlob.mockResolvedValue({
        blobId: 'blob123',
        blobObject: {
          id: '0xblobobj',
          storage: { end_epoch: 50 },
        },
      });

      const result = await service.upload(Buffer.from('test-data'), 5);

      expect(result).toEqual({
        blobId: 'blob123',
        suiObjectId: '0xblobobj',
        endEpoch: 50,
      });

      expect(mockWriteBlob).toHaveBeenCalledWith({
        blob: new Uint8Array(Buffer.from('test-data')),
        deletable: true,
        epochs: 5,
        signer: 'mock-signer',
        owner: '0xrelayeraddr',
        resume: undefined,
        onStep: expect.any(Function),
      });
    });

    it('should populate the real WAL cost (FROST) from live system state', async () => {
      // Metering hook for the M4 user-pays model: the store cost is recomputed
      // from the same fresh on-chain prices the write paid against, never faked.
      mockSystemState.mockResolvedValue({
        committee: { n_shards: 1000 },
        storage_price_per_unit_size: '100000',
        write_price_per_unit_size: '20000',
      });
      mockWriteBlob.mockResolvedValue({
        blobId: 'blobCost',
        blobObject: { id: '0xcost', storage: { end_epoch: 90 } },
      });

      // 1 MiB blob stored for 5 epochs -> 67 storage units.
      const result = await service.upload(Buffer.alloc(1024 * 1024), 5);

      // storage 67*100000*5 + write 67*20000 = 33_500_000 + 1_340_000
      expect(result.walCostMist).toBe(34_840_000n);
      expect(mockSystemState).toHaveBeenCalled();
    });

    it('should leave WAL cost undefined (unknown) when live state is unavailable', async () => {
      // No fabricated zero: if the cost cannot be computed, callers must see
      // undefined and treat it as unknown, not free.
      mockWriteBlob.mockResolvedValue({
        blobId: 'blobNoCost',
        blobObject: { id: '0xnocost', storage: { end_epoch: 91 } },
      });

      const result = await service.upload(Buffer.from('data'), 5);

      expect(result.walCostMist).toBeUndefined();
    });

    it('should reset the SDK cache before every upload so payment uses live state', async () => {
      // The cache goes stale at each Walrus epoch rollover; resetting before the
      // write computes the storage payment from fresh on-chain state and kills
      // the whole stale-cache abort class regardless of its signature.
      mockWriteBlob.mockResolvedValue({
        blobId: 'blobFresh',
        blobObject: { id: '0xfresh', storage: { end_epoch: 80 } },
      });

      await service.upload(Buffer.from('fresh-data'), 5);

      expect(mockReset).toHaveBeenCalledTimes(1);
      const resetOrder = mockReset.mock.invocationCallOrder[0];
      const writeOrder = mockWriteBlob.mock.invocationCallOrder[0];
      expect(resetOrder).toBeLessThan(writeOrder);
    });

    it('stores for the committed epochs, not WALRUS_STORE_EPOCHS', async () => {
      mockConfigGet.mockImplementation((key: string, defaultValue?: any) =>
        key === 'WALRUS_STORE_EPOCHS' ? 10 : defaultValue,
      );
      service.onModuleInit();

      mockWriteBlob.mockResolvedValue({
        blobId: 'blob123',
        blobObject: { id: '0xobj', storage: { end_epoch: 60 } },
      });

      await service.upload(Buffer.from('data'), 17);

      expect(mockWriteBlob).toHaveBeenCalledWith(
        expect.objectContaining({ epochs: 17, deletable: true }),
      );
    });

    it('meters the WAL cost for the same epochs the store used', async () => {
      mockSystemState.mockResolvedValue({
        committee: { n_shards: 1000 },
        storage_price_per_unit_size: '100000',
        write_price_per_unit_size: '20000',
      });
      mockWriteBlob.mockResolvedValue({
        blobId: 'blobCost',
        blobObject: { id: '0xcost', storage: { end_epoch: 90 } },
      });

      // 1 MiB -> 67 units: storage 67*100000*12 + write 67*20000.
      const result = await service.upload(Buffer.alloc(1024 * 1024), 12);
      expect(result.walCostMist).toBe(80_400_000n + 1_340_000n);
    });

    it('rejects a non-positive epochs value before any write', async () => {
      await expect(service.upload(Buffer.from('data'), 0)).rejects.toThrow('Invalid Walrus');
      expect(mockWriteBlob).not.toHaveBeenCalled();
    });

    it('should reset the SDK cache and retry once on the stale-cache balance::split abort', async () => {
      // First attempt fails with the stale-epoch balance::split abort; after
      // reset() the retry succeeds against refreshed on-chain state.
      mockWriteBlob
        .mockRejectedValueOnce(
          new Error('MoveAbort in 4th command, abort code: 2, in 0x2::balance::split'),
        )
        .mockResolvedValueOnce({
          blobId: 'blobRetry',
          blobObject: { id: '0xobjRetry', storage: { end_epoch: 70 } },
        });

      const result = await service.upload(Buffer.from('retry-data'), 5);

      // One proactive reset before the first write + one on the retry.
      expect(mockReset).toHaveBeenCalledTimes(2);
      expect(mockWriteBlob).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        blobId: 'blobRetry',
        suiObjectId: '0xobjRetry',
        endEpoch: 70,
      });
    });

    it('should reset and retry once on the balance::destroy_zero stale-cache abort', async () => {
      // The epoch-rollover abort surfaces as balance::destroy_zero (ENonZero,
      // code 0) when the stale price leaves a non-zero payment remainder. This is
      // the same stale-cache root cause as balance::split and must reset + retry.
      mockWriteBlob
        .mockRejectedValueOnce(
          new Error(
            'MoveAbort in 5th command, abort code: 0, in ' +
              "'0x0000000000000000000000000000000000000000000000000000000000000002::balance::destroy_zero' (instruction 8)",
          ),
        )
        .mockResolvedValueOnce({
          blobId: 'blobDz',
          blobObject: { id: '0xobjDz', storage: { end_epoch: 75 } },
        });

      const result = await service.upload(Buffer.from('dz-data'), 5);

      expect(mockReset).toHaveBeenCalledTimes(2);
      expect(mockWriteBlob).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        blobId: 'blobDz',
        suiObjectId: '0xobjDz',
        endEpoch: 75,
      });
    });

    it('should NOT retry on a generic/transient error (writeBlob is not idempotent)', async () => {
      // A non-stale-cache error (e.g. a network failure after the blob may have
      // already been registered) must propagate without a blind retry, which
      // would mint a duplicate orphan blob and double-pay storage. The single
      // proactive reset still runs before the one attempt.
      mockWriteBlob.mockRejectedValue(new Error('socket hang up'));

      await expect(service.upload(Buffer.from('fail-data'), 5)).rejects.toThrow('socket hang up');
      expect(mockReset).toHaveBeenCalledTimes(1);
      expect(mockWriteBlob).toHaveBeenCalledTimes(1);
    });

    it('should propagate when the stale-cache retry also fails', async () => {
      // No fabricated fallback: if reset + retry still fails, the error must
      // surface so the intent fails loudly rather than returning fake data.
      mockWriteBlob.mockRejectedValue(
        new Error('MoveAbort in 4th command, abort code: 2, in 0x2::balance::split'),
      );

      await expect(service.upload(Buffer.from('fail-data'), 5)).rejects.toThrow('balance::split');
      // One proactive reset + one on the retry.
      expect(mockReset).toHaveBeenCalledTimes(2);
      expect(mockWriteBlob).toHaveBeenCalledTimes(2);
    });
  });

  describe('resumable upload (#568)', () => {
    const OK = { blobId: 'b', blobObject: { id: '0xobj', storage: { end_epoch: 20 } } };
    const REGISTERED = {
      step: 'registered',
      blobId: 'b',
      blobObjectId: '0xobj',
      txDigest: 'reg-digest',
      nonce: 'bm9uY2U=',
    };

    function checkpoint(resume?: object) {
      return { resume: resume ? JSON.stringify(resume) : undefined, save: jest.fn() };
    }

    function liveEpoch(epoch: number) {
      mockSystemState.mockResolvedValue({ committee: { epoch, n_shards: 1000 } });
    }

    it('saves the registered and uploaded steps, not encoded/certified', async () => {
      mockWriteBlob.mockImplementation(async ({ onStep }) => {
        await onStep({ step: 'encoded', blobId: 'b', rootHash: 'r', unencodedSize: 1 });
        await onStep(REGISTERED);
        await onStep({ ...REGISTERED, step: 'uploaded', certificate: 'cert' });
        await onStep({ step: 'certified', blobId: 'b', blobObjectId: '0xobj', blobObject: {} });
        return OK;
      });
      const cp = checkpoint();

      await service.upload(Buffer.from('x'), 5, cp);

      expect(cp.save.mock.calls.map((c) => JSON.parse(c[0]).step)).toEqual([
        'registered',
        'uploaded',
      ]);
    });

    it('resumes a registration that still covers the committed epochs', async () => {
      liveEpoch(10);
      mockGetBlobObject.mockResolvedValue({ storage: { end_epoch: 15 } });
      mockWriteBlob.mockResolvedValue(OK);
      const cp = checkpoint(REGISTERED);

      await service.upload(Buffer.from('x'), 5, cp);

      expect(mockWriteBlob.mock.calls[0][0].resume).toEqual(REGISTERED);
      expect(cp.save).not.toHaveBeenCalledWith(null);
    });

    it('discards a registration a Walrus epoch has made too short', async () => {
      // Registered at epoch 10 for 5 epochs (ends 15); now epoch 11 needs 16, so
      // execute_store would abort after the WAL is spent. Register afresh instead.
      liveEpoch(11);
      mockGetBlobObject.mockResolvedValue({ storage: { end_epoch: 15 } });
      mockWriteBlob.mockResolvedValue(OK);
      const cp = checkpoint(REGISTERED);

      await service.upload(Buffer.from('x'), 5, cp);

      expect(cp.save).toHaveBeenCalledWith(null);
      expect(mockWriteBlob.mock.calls[0][0].resume).toBeUndefined();
    });

    it('discards a checkpoint whose blob object cannot be read', async () => {
      liveEpoch(10);
      mockGetBlobObject.mockRejectedValue(new Error('object deleted'));
      mockWriteBlob.mockResolvedValue(OK);
      const cp = checkpoint(REGISTERED);

      await service.upload(Buffer.from('x'), 5, cp);

      expect(cp.save).toHaveBeenCalledWith(null);
      expect(mockWriteBlob.mock.calls[0][0].resume).toBeUndefined();
    });

    it('keeps the checkpoint when the resume check itself hits an outage', async () => {
      mockGetBlobObject.mockRejectedValue(new NotEnoughBlobConfirmationsError('nodes down'));
      const cp = checkpoint(REGISTERED);

      await expect(service.upload(Buffer.from('x'), 5, cp)).rejects.toBeInstanceOf(
        WalrusUnavailableError,
      );
      expect(cp.save).not.toHaveBeenCalled();
      expect(mockWriteBlob).not.toHaveBeenCalled();
    });

    it('reports a relay timeout as WalrusUnavailableError', async () => {
      const timeout = Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      });
      mockWriteBlob.mockRejectedValue(timeout);

      await expect(service.upload(Buffer.from('x'), 5)).rejects.toBeInstanceOf(
        WalrusUnavailableError,
      );
      expect(mockWriteBlob).toHaveBeenCalledTimes(1);
    });

    it('reports a storage node quorum failure as WalrusUnavailableError', async () => {
      mockWriteBlob.mockRejectedValue(
        new NotEnoughBlobConfirmationsError('Too many failures while writing blob b to nodes'),
      );

      await expect(service.upload(Buffer.from('x'), 5)).rejects.toBeInstanceOf(
        WalrusUnavailableError,
      );
    });
  });

  describe('isWalrusOutage', () => {
    it.each([
      ['relay timeout', Object.assign(new Error('aborted'), { name: 'TimeoutError' })],
      ['node quorum', new NotEnoughBlobConfirmationsError('x')],
      ['network', new TypeError('fetch failed')],
      ['quorum message', new Error('Too many failures while writing blob b to nodes')],
    ])('treats %s as an outage', (_label, err) => {
      expect(isWalrusOutage(err)).toBe(true);
    });

    it.each([
      ['Move abort', new Error('MoveAbort ... 0x2::balance::split')],
      ['WAL shortfall', new Error('Insufficient balance of 0x8::wal::WAL for owner 0x1')],
      ['undefined', undefined],
    ])('does not treat %s as an outage', (_label, err) => {
      expect(isWalrusOutage(err)).toBe(false);
    });
  });

  describe('resolveStoreEpochs', () => {
    const withMaxAhead = (length: number) =>
      mockSystemState.mockResolvedValue({ future_accounting: { length } });

    it('uses the committed epochs when within both caps', async () => {
      withMaxAhead(53);
      await expect(service.resolveStoreEpochs(20)).resolves.toEqual({
        ok: true,
        epochs: 20,
        source: 'committed',
      });
    });

    it('rejects above WALRUS_MAX_EPOCHS without reading Walrus state', async () => {
      mockConfigGet.mockImplementation((key: string, defaultValue?: any) =>
        key === 'WALRUS_MAX_EPOCHS' ? 10 : defaultValue,
      );
      service.onModuleInit();

      const r = await service.resolveStoreEpochs(11);
      expect(r.ok).toBe(false);
      expect(mockSystemState).not.toHaveBeenCalled();
    });

    it("rejects above Walrus's own max_epochs_ahead", async () => {
      withMaxAhead(8);
      const r = await service.resolveStoreEpochs(9);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain('max storable 8');
    });

    it('falls back to WALRUS_STORE_EPOCHS only for a commitment with no epochs', async () => {
      withMaxAhead(53);
      await expect(service.resolveStoreEpochs(undefined)).resolves.toEqual({
        ok: true,
        epochs: 5,
        source: 'legacy_default',
      });
    });

    it('fails loud when the Walrus cap cannot be read', async () => {
      // default mock: systemState rejects
      await expect(service.resolveStoreEpochs(5)).rejects.toThrow('no system state');
    });
  });
});
