import { writeFileSync } from 'fs';
import { SuiService } from './sui.service';
import { SuiCheckpointService } from './sui-checkpoint.service';
import { MetricsService } from '../../metrics/metrics.service';

jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  writeFileSync: jest.fn(),
}));

const LZ_PKG = '0xa4420716d875fa323c5d543876d03979607dea3c428818566d25d82fea6f6656';

const b64 = (bytes: number[]) => Buffer.from(bytes).toString('base64');

// An IntentReceived event node in the shape Sui GraphQL returns. M3 (#238): the
// event carries the committed reference (committed_blob_id u256, size u32,
// encoding_type u8, storage_epochs u32, deadline u64) instead of the in-band
// payload. Byte vectors are base64 strings, u8/u32 numbers, u64/u256 strings.
function eventNode(
  fields: Partial<{
    intent_id: number[];
    committed_blob_id: string;
    size: number;
    encoding_type: number;
    storage_epochs: number;
    deadline: string;
    src_eid: number;
    nonce: string;
  }> = {},
  opts: { digest?: string; checkpoint?: number } = {},
) {
  return {
    contents: {
      json: {
        intent_id: b64(fields.intent_id ?? Array.from({ length: 32 }, () => 1)),
        committed_blob_id: fields.committed_blob_id ?? '0',
        size: fields.size ?? 0,
        encoding_type: fields.encoding_type ?? 0,
        storage_epochs: fields.storage_epochs ?? 5,
        deadline: fields.deadline ?? '0',
        src_eid: fields.src_eid ?? 40161,
        nonce: fields.nonce ?? '1',
      },
    },
    transaction: {
      digest: opts.digest ?? 'txdigest123',
      effects: { checkpoint: { sequenceNumber: opts.checkpoint ?? 100 } },
    },
  };
}

function page(nodes: any[], next?: string) {
  return {
    data: {
      events: { pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null }, nodes },
    },
  };
}

function watermark(seq: number) {
  return { data: { checkpoint: { sequenceNumber: seq } } };
}

function makeService(responses: any[], opts: { fullnodeCheckpoint?: string | Error } = {}) {
  const query = jest.fn();
  for (const r of responses) {
    if (r instanceof Error) query.mockRejectedValueOnce(r);
    else query.mockResolvedValueOnce(r);
  }
  const fullnode = opts.fullnodeCheckpoint ?? '0';
  const sui = {
    getLzPackageId: jest.fn().mockReturnValue(LZ_PKG),
    getGraphQLClient: jest.fn().mockReturnValue({ query }),
    getCheckpoint:
      fullnode instanceof Error
        ? jest.fn().mockRejectedValue(fullnode)
        : jest.fn().mockResolvedValue(fullnode),
  } as unknown as SuiService;
  const metrics = { setCheckpointCursorLag: jest.fn() } as unknown as MetricsService;
  const svc = new SuiCheckpointService(sui, metrics);
  const callback = jest.fn().mockResolvedValue(undefined);
  svc.setOnEventCallback(callback);
  return { svc, query, callback, metrics };
}

const written = () => (writeFileSync as jest.Mock).mock.calls.map((c) => c[1]);

beforeEach(() => {
  (writeFileSync as jest.Mock).mockReset();
});

describe('SuiCheckpointService.toLzEvent', () => {
  const { svc } = makeService([]);

  it('decodes every IntentReceived field', () => {
    const intentBytes = Array.from({ length: 32 }, (_, i) => i);
    const event = svc.toLzEvent(
      eventNode({
        intent_id: intentBytes,
        committed_blob_id: '123',
        size: 3,
        storage_epochs: 12,
        deadline: '1700000000',
        src_eid: 40161,
        nonce: '7',
      }),
    );

    expect(event).not.toBeNull();
    expect(event!.intentId).toBe('0x' + Buffer.from(intentBytes).toString('hex'));
    expect(event!.committedBlobId).toBe('123');
    expect(event!.size).toBe(3);
    // The committed storage duration drives how long the relayer stores the blob.
    expect(event!.storageEpochs).toBe(12);
    expect(event!.deadline).toBe(1700000000n);
    expect(event!.srcEid).toBe(40161);
    expect(event!.nonce).toBe(7n);
    // The delivery tx digest rides along as the "Delivered to Sui" proof.
    expect(event!.deliveryDigest).toBe('txdigest123');
  });

  it('keeps a u256 committed_blob_id exact', () => {
    const big = '90681048982585485449125370236772004111099969887055704919568511339232268550915';
    expect(svc.toLzEvent(eventNode({ committed_blob_id: big }))!.committedBlobId).toBe(big);
  });

  it('returns null without json contents', () => {
    expect(svc.toLzEvent({ contents: { json: null } })).toBeNull();
    expect(svc.toLzEvent({})).toBeNull();
  });

  it('returns null when intent_id is missing', () => {
    const node = eventNode();
    delete (node.contents.json as any).intent_id;
    expect(svc.toLzEvent(node)).toBeNull();
  });
});

describe('SuiCheckpointService.poll', () => {
  it('delivers events in order and advances the cursor to the watermark', async () => {
    const { svc, query, callback } = makeService([
      watermark(200),
      page([
        eventNode({ nonce: '1' }, { checkpoint: 150 }),
        eventNode({ nonce: '2' }, { checkpoint: 160 }),
      ]),
    ]);

    await svc.poll(100n);

    expect(callback.mock.calls.map((c) => c[0].nonce)).toEqual([1n, 2n]);
    expect(written()).toEqual(['200']);
    // Range is (cursor, watermark]: afterCheckpoint and beforeCheckpoint are exclusive.
    expect(query.mock.calls[1][0].variables).toMatchObject({
      type: `${LZ_PKG}::lz_receiver::IntentReceived`,
      afterCheckpoint: 100,
      beforeCheckpoint: 201,
      after: null,
    });
  });

  it('follows pagination and checkpoints progress between pages', async () => {
    const { svc, query, callback } = makeService([
      watermark(500),
      page(
        [
          eventNode({ nonce: '1' }, { checkpoint: 150 }),
          eventNode({ nonce: '2' }, { checkpoint: 300 }),
        ],
        'c1',
      ),
      page([eventNode({ nonce: '3' }, { checkpoint: 300 })]),
    ]);

    await svc.poll(100n);

    expect(callback).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2][0].variables.after).toBe('c1');
    // Checkpoint 300 may continue on the next page, so mid-way progress stops at 299.
    expect(written()).toEqual(['299', '500']);
  });

  it('does not query events when already at the watermark', async () => {
    const { svc, query, callback } = makeService([watermark(100)]);

    await svc.poll(100n);

    expect(query).toHaveBeenCalledTimes(1);
    expect(callback).not.toHaveBeenCalled();
    expect(written()).toEqual([]);
  });

  it('advances past a range with no events', async () => {
    const { svc } = makeService([watermark(900), page([])]);

    await svc.poll(100n);

    expect(written()).toEqual(['900']);
  });

  it('leaves the cursor untouched when a page fails', async () => {
    const { svc } = makeService([watermark(500), new Error('Service Unavailable')]);

    await expect(svc.poll(100n)).rejects.toThrow('Service Unavailable');
    expect(written()).toEqual([]);
  });

  it('does not advance past an event whose callback threw', async () => {
    const { svc, callback } = makeService([
      watermark(500),
      page([eventNode({}, { checkpoint: 150 })]),
    ]);
    callback.mockRejectedValueOnce(new Error('db down'));

    await expect(svc.poll(100n)).rejects.toThrow('db down');
    expect(written()).toEqual([]);
  });

  it('treats GraphQL errors as a failed pass', async () => {
    const { svc } = makeService([{ errors: [{ message: 'rate limited' }] }]);

    await expect(svc.poll(100n)).rejects.toThrow('GraphQL error: rate limited');
    expect(written()).toEqual([]);
  });

  it('reports lag against the fullnode checkpoint', async () => {
    const { svc, metrics } = makeService([watermark(100)], { fullnodeCheckpoint: '105' });

    await svc.poll(100n);

    expect(metrics.setCheckpointCursorLag).toHaveBeenCalledWith(5);
  });

  it('keeps polling when the fullnode lag read fails', async () => {
    const { svc, callback } = makeService(
      [watermark(200), page([eventNode({}, { checkpoint: 150 })])],
      {
        fullnodeCheckpoint: new Error('UNAVAILABLE'),
      },
    );

    await svc.poll(100n);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(written()).toEqual(['200']);
  });
});
