import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkContent, sniff } from './content.ts';

const bytes = (...b: number[]) => new Uint8Array(b);

test('recognizes images and PDF by their magic bytes', () => {
  assert.equal(sniff(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0)), 'image/png');
  assert.equal(sniff(bytes(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
  assert.equal(sniff(bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)), 'image/gif');
  assert.equal(sniff(bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50)), 'image/webp');
  assert.equal(sniff(new TextEncoder().encode('%PDF-1.7\n')), 'application/pdf');
});

test('accepts UTF-8 text including emoji and newlines', () => {
  const r = checkContent(new TextEncoder().encode('hello Walrus 🦭\nline two\ttab'));
  assert.deepEqual(r, { ok: true, mimeType: 'text/plain', size: 30 });
});

test('rejects binary that is not a known type', () => {
  const r = checkContent(bytes(0x00, 0x01, 0x02, 0xfe));
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /not supported/);
});

test('rejects an empty file', () => {
  assert.equal(checkContent(new Uint8Array()).ok, false);
});

test('rejects a file over the limit before anything is spent', () => {
  const r = checkContent(new Uint8Array(11).fill(0x41), 10);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /up to 10 B/);
});
