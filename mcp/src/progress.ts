import type { StoreRecord } from './store-repo.ts';

/**
 * The round-trip of one store as the same five hops the Bosphor dApp shows,
 * built from the store's state and the relayer's real hops. Only what really
 * happened is shown as done; a hop with no evidence yet stays pending.
 */
export type StepState = 'pending' | 'active' | 'done' | 'failed';

export type HopKey = 'submitted' | 'received' | 'stored_walrus' | 'recorded_sui' | 'proof_sent';

export interface ProgressStep {
  key: HopKey;
  label: string;
  state: StepState;
  link: { label: string; url: string } | null;
}

export interface Hop {
  hop: string;
  txHash?: string;
}

export interface ProgressLinks {
  evmTx: (h: string) => string;
  suiTx: (d: string) => string;
  walruscanBlob: (blobId: string) => string;
}

// Labels match the dApp's cross-chain hops (bosphor-dapp lib/uploads/format.ts).
const STEPS: { key: HopKey; label: string }[] = [
  { key: 'submitted', label: 'Submitted on-chain' },
  { key: 'received', label: 'Delivered to Sui' },
  { key: 'stored_walrus', label: 'Stored on Walrus' },
  { key: 'recorded_sui', label: 'Recorded on Sui' },
  { key: 'proof_sent', label: 'Proof returned to origin' },
];

const PAID: StoreRecord['status'][] = ['submitted', 'uploaded', 'proven'];

export function storeProgress(
  s: Pick<StoreRecord, 'status' | 'txHash' | 'blobId'>,
  hops: readonly Hop[],
  links: ProgressLinks,
): ProgressStep[] {
  const seen = new Set(hops.map((h) => h.hop));
  const tx = (key: HopKey) => hops.find((h) => h.hop === key && h.txHash)?.txHash;
  const proven = s.status === 'proven';
  const chainLink = (hash: string | undefined) =>
    !hash ? null : hash.startsWith('0x') ? { label: 'View on explorer', url: links.evmTx(hash) } : { label: 'View on Suiscan', url: links.suiTx(hash) };

  const isDone = (key: HopKey) =>
    proven || seen.has(key) || (key === 'submitted' && (PAID.includes(s.status) || Boolean(s.txHash)));

  const linkFor = (key: HopKey) => {
    switch (key) {
      case 'submitted':
        return chainLink(tx('submitted') ?? s.txHash ?? undefined);
      case 'stored_walrus':
        return s.blobId ? { label: 'View blob on Walruscan', url: links.walruscanBlob(s.blobId) } : null;
      default:
        return chainLink(tx(key));
    }
  };

  let reachedActive = false;
  return STEPS.map(({ key, label }) => {
    let state: StepState = 'pending';
    if (isDone(key)) state = 'done';
    else if (!reachedActive) {
      state = s.status === 'failed' ? 'failed' : 'active';
      reachedActive = true;
    }
    return { key, label, state, link: state === 'done' ? linkFor(key) : null };
  });
}
