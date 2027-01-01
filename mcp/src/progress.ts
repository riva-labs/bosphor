import type { StoreRecord } from './store-repo.ts';

/**
 * The round-trip of one store as steps a person can follow, built from the
 * store's own state and the relayer's hops. Only what really happened is shown
 * as done; a step with no evidence yet stays pending.
 */
export type StepState = 'pending' | 'active' | 'done' | 'failed';

export interface ProgressStep {
  key: 'pay' | 'layerzero' | 'walrus' | 'proof';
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
  lzTx: (h: string) => string;
  suiTx: (d: string) => string;
  walrusBlob: (blobId: string) => string;
}

const PAID: StoreRecord['status'][] = ['submitted', 'uploaded', 'proven'];

export function storeProgress(
  s: Pick<StoreRecord, 'status' | 'txHash' | 'blobId'>,
  hops: readonly Hop[],
  links: ProgressLinks,
): ProgressStep[] {
  const has = (name: string) => hops.some((h) => h.hop === name);
  const hopTx = (name: string) => hops.find((h) => h.hop === name && h.txHash)?.txHash;
  const proven = s.status === 'proven';

  const done = {
    pay: proven || PAID.includes(s.status) || has('submitted') || Boolean(s.txHash),
    layerzero: proven || has('received') || has('stored_walrus') || has('recorded_sui') || has('proof_sent'),
    walrus: proven || has('stored_walrus') || has('recorded_sui') || has('proof_sent'),
    proof: proven,
  };

  const received = hopTx('received');
  const recorded = hopTx('recorded_sui');
  const steps: ProgressStep[] = [
    { key: 'pay', label: 'Pay on Sepolia', state: 'pending', link: s.txHash ? { label: 'Sepolia tx', url: links.evmTx(s.txHash) } : null },
    {
      key: 'layerzero',
      label: 'LayerZero to Sui',
      state: 'pending',
      link: received ? { label: 'Sui tx', url: links.suiTx(received) } : s.txHash ? { label: 'LayerZero', url: links.lzTx(s.txHash) } : null,
    },
    {
      key: 'walrus',
      label: 'Stored on Walrus',
      state: 'pending',
      link: s.blobId ? { label: 'Walrus blob', url: links.walrusBlob(s.blobId) } : recorded ? { label: 'Sui record', url: links.suiTx(recorded) } : null,
    },
    { key: 'proof', label: 'Proof back on Sepolia', state: 'pending', link: null },
  ];

  let reachedActive = false;
  for (const step of steps) {
    if (done[step.key]) {
      step.state = 'done';
    } else if (!reachedActive) {
      step.state = s.status === 'failed' ? 'failed' : 'active';
      reachedActive = true;
    }
  }
  return steps;
}
