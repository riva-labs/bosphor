import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Encrypts burner wallet private keys at rest with AES-256-GCM under a master
 * key that lives in the environment, never in the database. A database leak on
 * its own therefore exposes no key. The sealed form is
 * `v1:<iv b64>:<tag b64>:<ciphertext b64>`; the version prefix leaves room to
 * rotate the scheme without guessing at old rows.
 */
export class KeyVault {
  private readonly key: Buffer;

  /** @param masterKeyHex - 32-byte master key as 64 hex characters. */
  constructor(masterKeyHex: string) {
    const hex = masterKeyHex.startsWith('0x') ? masterKeyHex.slice(2) : masterKeyHex;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new Error('MCP_MASTER_KEY must be 32 bytes as 64 hex characters');
    }
    this.key = Buffer.from(hex, 'hex');
  }

  seal(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
  }

  /** Throws if the value was tampered with or sealed under another key. */
  open(sealed: string): string {
    const parts = sealed.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('unsupported sealed key format');
    const [, ivB64, tagB64, ctB64] = parts as [string, string, string, string];
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
  }
}
