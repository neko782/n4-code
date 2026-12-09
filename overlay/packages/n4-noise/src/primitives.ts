import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x448 } from "@noble/curves/ed448.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";

export const DHLEN = 56;
export const HASHLEN = 64;
export const KEYLEN = 32;
export const TAGLEN = 16;
export const PSKLEN = 32;
export const KEM_PUBLIC_KEY_LEN = 1568;
export const KEM_CIPHERTEXT_LEN = 1568;
export const MAX_MESSAGE_LEN = 65535;

export type RandomBytes = (length: number) => Uint8Array;

export const defaultRandom: RandomBytes = (length) => randomBytes(length);

export interface KeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export type NoiseErrorCode = "decrypt" | "length" | "state" | "key" | "psk";

// A plain Error so the crypto core stays usable without Effect (mobile proxy, tests).
// @effect-diagnostics-next-line extendsNativeError:off
export class NoiseError extends Error {
  override readonly name = "NoiseError";
  readonly code: NoiseErrorCode;

  constructor(code: NoiseErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export const EMPTY = new Uint8Array(0);

export function concatBytes(...parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function keyPairFromSecret(secretKey: Uint8Array): KeyPair {
  if (secretKey.length !== DHLEN) throw new NoiseError("key", "X448 secret key must be 56 bytes");
  return { secretKey, publicKey: x448.getPublicKey(secretKey) };
}

export function generateKeyPair(random: RandomBytes = defaultRandom): KeyPair {
  return keyPairFromSecret(random(DHLEN));
}

export function dh(keyPair: KeyPair, publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== DHLEN) throw new NoiseError("key", "X448 public key must be 56 bytes");
  try {
    return x448.getSharedSecret(keyPair.secretKey, publicKey);
  } catch {
    throw new NoiseError("key", "X448 rejected the peer public key");
  }
}

// Noise ChaChaPoly nonce: 32 zero bits, then the 64-bit counter little-endian.
function nonceBytes(n: number | "max"): Uint8Array {
  const nonce = new Uint8Array(12);
  if (n === "max") {
    nonce.fill(0xff, 4);
    return nonce;
  }
  const view = new DataView(nonce.buffer);
  view.setUint32(4, n >>> 0, true);
  view.setUint32(8, Math.floor(n / 0x1_0000_0000), true);
  return nonce;
}

export function encrypt(
  key: Uint8Array,
  n: number | "max",
  ad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  return chacha20poly1305(key, nonceBytes(n), ad).encrypt(plaintext);
}

export function decrypt(
  key: Uint8Array,
  n: number,
  ad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  if (ciphertext.length < TAGLEN) throw new NoiseError("decrypt", "ciphertext shorter than tag");
  try {
    return chacha20poly1305(key, nonceBytes(n), ad).decrypt(ciphertext);
  } catch {
    throw new NoiseError("decrypt", "authentication failed");
  }
}

export function hash(data: Uint8Array): Uint8Array {
  return blake2b(data);
}

const hmacHash = (key: Uint8Array, data: Uint8Array) => hmac(blake2b, key, data);

export function hkdf(
  chainingKey: Uint8Array,
  ikm: Uint8Array,
  outputs: 2,
): [Uint8Array, Uint8Array];
export function hkdf(
  chainingKey: Uint8Array,
  ikm: Uint8Array,
  outputs: 3,
): [Uint8Array, Uint8Array, Uint8Array];
export function hkdf(chainingKey: Uint8Array, ikm: Uint8Array, outputs: 2 | 3): Uint8Array[] {
  const temp = hmacHash(chainingKey, ikm);
  const out1 = hmacHash(temp, Uint8Array.of(1));
  const out2 = hmacHash(temp, concatBytes(out1, Uint8Array.of(2)));
  if (outputs === 2) return [out1, out2];
  return [out1, out2, hmacHash(temp, concatBytes(out2, Uint8Array.of(3)))];
}

export function kemKeyPair(random: RandomBytes = defaultRandom): KeyPair {
  return ml_kem1024.keygen(random(64));
}

export function kemEncapsulate(
  publicKey: Uint8Array,
  random: RandomBytes = defaultRandom,
): { readonly cipherText: Uint8Array; readonly sharedSecret: Uint8Array } {
  try {
    return ml_kem1024.encapsulate(publicKey, random(32));
  } catch {
    throw new NoiseError("key", "ML-KEM rejected the peer encapsulation key");
  }
}

export function kemDecapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array {
  return ml_kem1024.decapsulate(cipherText, secretKey);
}
