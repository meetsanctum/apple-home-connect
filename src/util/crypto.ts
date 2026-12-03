/**
 * Cryptographic primitives shared by the AirPlay, pairing, and Companion layers:
 * HKDF-SHA512 key derivation and ChaCha20-Poly1305 AEAD from node:crypto.
 */

import { hkdf, createCipheriv, createDecipheriv, randomBytes, createPublicKey, createPrivateKey, type KeyObject } from 'node:crypto';
import { promisify } from 'node:util';

const hkdfAsync = promisify(hkdf);

/** DER prefixes that wrap a raw 32-byte key for node:crypto import (key bytes are appended). */
export const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
export const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** Import a raw 32-byte X25519 public key. */
export function x25519PublicKeyFromRaw(raw: Buffer): KeyObject {
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

/** Import a raw 32-byte Ed25519 public key. */
export function ed25519PublicKeyFromRaw(raw: Buffer): KeyObject {
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

/** Import an Ed25519 private key from its raw 32-byte seed (e.g. the stored clientLTSK); the temporary DER copy is zeroed. */
export function ed25519PrivateKeyFromSeed(seed: Buffer): KeyObject {
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  try { return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }); } finally { der.fill(0); }
}

/**
 * Derive `length` bytes with HKDF-SHA512. String salt/info are UTF-8 encoded,
 * matching the ASCII labels (e.g. "Control-Salt") used by HAP and AirPlay.
 */
export async function hkdfSha512(
  ikm: Buffer,
  salt: Buffer | string,
  info: Buffer | string,
  length: number,
): Promise<Buffer> {
  const derived = await hkdfAsync(
    'sha512',
    ikm,
    typeof salt === 'string' ? Buffer.from(salt) : salt,
    typeof info === 'string' ? Buffer.from(info) : info,
    length,
  );
  return Buffer.from(derived);
}

/**
 * ChaCha20-Poly1305 encrypt with a 16-byte tag. Returns ciphertext and tag separately;
 * callers append the tag themselves when the wire format requires it.
 */
export function encryptChaCha20(
  key: Buffer,
  nonce: Buffer,
  plaintext: Buffer,
  aad: Buffer,
): { ciphertext: Buffer; tag: Buffer } {
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, tag: cipher.getAuthTag() };
}

/**
 * ChaCha20-Poly1305 decrypt with a separately supplied 16-byte tag.
 * @throws if authentication fails (bad key, nonce, AAD, or tampered data).
 */
export function decryptChaCha20(
  key: Buffer,
  nonce: Buffer,
  ciphertext: Buffer,
  tag: Buffer,
  aad: Buffer,
): Buffer {
  const decipher = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad, { plaintextLength: ciphertext.length });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Build a counter nonce. For the default 12-byte length the 64-bit little-endian counter
 * fills bytes 4-11 (4 leading zero bytes, as HAP sessions use); for any other length it is
 * written at offset 0, so `length` must be at least 8.
 */
export function generateNonce(counter: bigint, length: number = 12): Buffer {
  const nonce = Buffer.alloc(length, 0);
  nonce.writeBigUInt64LE(counter, length === 12 ? 4 : 0);
  return nonce;
}

/** Cryptographically secure random bytes (thin wrapper over `crypto.randomBytes`). */
export function generateRandomBytes(size: number): Buffer {
  return randomBytes(size);
}
