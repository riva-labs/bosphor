import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyVault } from './key-vault.ts';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

test('round-trips a private key', () => {
  const vault = new KeyVault(KEY_A);
  const pk = '0x' + '1f'.repeat(32);
  const sealed = vault.seal(pk);
  assert.notEqual(sealed, pk);
  assert.ok(!sealed.includes(pk.slice(2)));
  assert.equal(vault.open(sealed), pk);
});

test('uses a fresh iv per seal', () => {
  const vault = new KeyVault(KEY_A);
  assert.notEqual(vault.seal('same'), vault.seal('same'));
});

test('rejects a tampered ciphertext', () => {
  const vault = new KeyVault(KEY_A);
  const parts = vault.seal('secret').split(':');
  const ct = Buffer.from(parts[3]!, 'base64');
  ct[0] = ct[0]! ^ 0xff;
  parts[3] = ct.toString('base64');
  assert.throws(() => vault.open(parts.join(':')));
});

test('rejects a value sealed under another master key', () => {
  const sealed = new KeyVault(KEY_A).seal('secret');
  assert.throws(() => new KeyVault(KEY_B).open(sealed));
});

test('rejects a malformed master key', () => {
  assert.throws(() => new KeyVault('abc'), /64 hex/);
});
