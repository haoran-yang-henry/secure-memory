import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encryptText,
  decryptEnvelope,
  isEnvelope,
  b64encode,
  b64decode,
  FORMAT_ID,
} from '../extension/src/lib/crypto.js';

// Low iteration count keeps the suite fast; production default is 600k.
const FAST = { iterations: 1000 };

test('encrypt/decrypt roundtrip preserves unicode text', async () => {
  const plaintext = '# 记忆\n\n用户喜欢简洁的中文回答 🚀\nMultiline, too.';
  const envelope = await encryptText(plaintext, 'correct horse battery', FAST);
  assert.equal(envelope.format, FORMAT_ID);
  assert.ok(isEnvelope(envelope));
  assert.equal(await decryptEnvelope(envelope, 'correct horse battery'), plaintext);
});

test('wrong password fails loudly, never returns garbage', async () => {
  const envelope = await encryptText('secret', 'password-one', FAST);
  await assert.rejects(decryptEnvelope(envelope, 'password-two'), /DECRYPT_FAILED/);
});

test('tampered ciphertext is rejected (GCM authentication)', async () => {
  const envelope = await encryptText('secret', 'pw12345678', FAST);
  const bytes = b64decode(envelope.ciphertext);
  bytes[0] ^= 0xff;
  envelope.ciphertext = b64encode(bytes);
  await assert.rejects(decryptEnvelope(envelope, 'pw12345678'), /DECRYPT_FAILED/);
});

test('envelope is self-describing (KDF params + cipher recorded)', async () => {
  const envelope = await encryptText('x', 'pw12345678', { ...FAST, hint: 'the usual' });
  assert.equal(envelope.kdf.name, 'PBKDF2');
  assert.equal(envelope.kdf.iterations, 1000);
  assert.equal(envelope.cipher.name, 'AES-256-GCM');
  assert.equal(envelope.hint, 'the usual');
  assert.ok(envelope.kdf.salt.length > 0);
  assert.ok(envelope.cipher.iv.length > 0);
});

test('salts and IVs are unique per export', async () => {
  const a = await encryptText('x', 'pw12345678', FAST);
  const b = await encryptText('x', 'pw12345678', FAST);
  assert.notEqual(a.kdf.salt, b.kdf.salt);
  assert.notEqual(a.cipher.iv, b.cipher.iv);
  assert.notEqual(a.ciphertext, b.ciphertext);
});

test('future format versions are refused instead of misread', async () => {
  const envelope = await encryptText('x', 'pw12345678', FAST);
  envelope.version = 99;
  await assert.rejects(decryptEnvelope(envelope, 'pw12345678'), /UNSUPPORTED_VERSION/);
});

test('empty password is refused at encryption time', async () => {
  await assert.rejects(encryptText('x', '', FAST), /EMPTY_PASSWORD/);
});
