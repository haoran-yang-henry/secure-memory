// Shared crypto module: runs unchanged in the extension (popup) and in Node >= 20
// (tools/decrypt.mjs, tests). Zero dependencies — WebCrypto only.
//
// Scheme: PBKDF2-SHA256 (600k iterations, OWASP 2023 recommendation) -> AES-256-GCM.
// GCM gives authenticated encryption: wrong password or tampered ciphertext both
// fail loudly instead of producing garbage plaintext.

export const FORMAT_ID = 'secure-memory-encrypted';
export const FORMAT_VERSION = 1;
export const DEFAULT_ITERATIONS = 600_000;

const te = new TextEncoder();
const td = new TextDecoder();
const subtle = globalThis.crypto.subtle;

export function b64encode(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function b64decode(str) {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function deriveKey(password, salt, iterations) {
  const baseKey = await subtle.importKey('raw', te.encode(password), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypt plaintext with a password. Returns a self-describing envelope object. */
export async function encryptText(plaintext, password, opts = {}) {
  if (!password) throw new Error('EMPTY_PASSWORD');
  const iterations = opts.iterations ?? DEFAULT_ITERATIONS;
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, iterations);
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(plaintext));
  return {
    format: FORMAT_ID,
    version: FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: b64encode(salt) },
    cipher: { name: 'AES-256-GCM', iv: b64encode(iv) },
    ciphertext: b64encode(new Uint8Array(ciphertext)),
    ...(opts.hint ? { hint: opts.hint } : {}),
  };
}

/** True if the object looks like one of our encrypted envelopes. */
export function isEnvelope(obj) {
  return Boolean(obj) && obj.format === FORMAT_ID && typeof obj.ciphertext === 'string';
}

/** Decrypt an envelope. Throws DECRYPT_FAILED on wrong password or tampering. */
export async function decryptEnvelope(envelope, password) {
  if (!isEnvelope(envelope)) throw new Error('NOT_AN_ENVELOPE');
  if (envelope.version > FORMAT_VERSION) {
    throw new Error(`UNSUPPORTED_VERSION: file is v${envelope.version}, tool supports v${FORMAT_VERSION}`);
  }
  const salt = b64decode(envelope.kdf.salt);
  const iv = b64decode(envelope.cipher.iv);
  const key = await deriveKey(password, salt, envelope.kdf.iterations);
  try {
    const plaintext = await subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      b64decode(envelope.ciphertext),
    );
    return td.decode(plaintext);
  } catch {
    throw new Error('DECRYPT_FAILED: wrong password or corrupted file');
  }
}
