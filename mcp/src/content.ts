/**
 * Input rules for anything a user stores through the connector. Every check
 * runs before a wallet is funded or a transaction is sent, so a bad input never
 * costs the user a store or Bosphor any gas.
 */

export const MAX_STORE_BYTES = 5 * 1024 * 1024;

/** MIME types the trial accepts, with how they are recognized. */
export type StoredKind = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'application/pdf' | 'text/plain';

export type ContentCheck =
  | { ok: true; mimeType: StoredKind; size: number }
  | { ok: false; reason: string };

const startsWith = (b: Uint8Array, sig: number[], offset = 0) =>
  b.length >= offset + sig.length && sig.every((v, i) => b[offset + i] === v);

/** Recognize the file from its bytes, never from a client-supplied name or type. */
export function sniff(bytes: Uint8Array): StoredKind | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return 'image/webp';
  }
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  if (isUtf8Text(bytes)) return 'text/plain';
  return null;
}

function isUtf8Text(bytes: Uint8Array): boolean {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Reject binary that happens to decode: NUL and most C0 controls never
    // appear in text (tab, newline and carriage return are fine).
    return !/[\u0000-\u0008\u000e-\u001f]/.test(text);
  } catch {
    return false;
  }
}

export function checkContent(bytes: Uint8Array, maxBytes: number = MAX_STORE_BYTES): ContentCheck {
  if (bytes.length === 0) return { ok: false, reason: 'The file is empty.' };
  if (bytes.length > maxBytes) {
    return {
      ok: false,
      reason: `The file is ${formatSize(bytes.length)}. The trial stores files up to ${formatSize(maxBytes)}.`,
    };
  }
  const mimeType = sniff(bytes);
  if (!mimeType) {
    return {
      ok: false,
      reason: 'This file type is not supported in the trial. Use an image (PNG, JPEG, GIF, WebP), a PDF, or text.',
    };
  }
  return { ok: true, mimeType, size: bytes.length };
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}
