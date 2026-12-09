import {
  concatBytes,
  decrypt,
  EMPTY,
  encrypt,
  hash,
  HASHLEN,
  hkdf,
  KEYLEN,
  NoiseError,
} from "./primitives.ts";

// Counters stop at 2^53 - 1 (a stricter cap than Noise's 2^64 - 1) so they stay exact JS numbers.
const MAX_NONCE = Number.MAX_SAFE_INTEGER;
const ZERO_KEY = new Uint8Array(KEYLEN);

export class CipherState {
  #key: Uint8Array | null;
  #nonce = 0;

  constructor(key: Uint8Array | null = null) {
    this.#key = key;
  }

  get nonce(): number {
    return this.#nonce;
  }

  hasKey(): boolean {
    return this.#key !== null;
  }

  initializeKey(key: Uint8Array): void {
    this.#key = key;
    this.#nonce = 0;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.#key === null) return plaintext;
    if (this.#nonce >= MAX_NONCE) throw new NoiseError("state", "nonce exhausted");
    const ciphertext = encrypt(this.#key, this.#nonce, ad, plaintext);
    this.#nonce++;
    return ciphertext;
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.#key === null) return ciphertext;
    if (this.#nonce >= MAX_NONCE) throw new NoiseError("state", "nonce exhausted");
    const plaintext = decrypt(this.#key, this.#nonce, ad, ciphertext);
    this.#nonce++;
    return plaintext;
  }

  rekey(): void {
    if (this.#key === null) throw new NoiseError("state", "rekey without a key");
    this.#key = encrypt(this.#key, "max", EMPTY, ZERO_KEY).subarray(0, KEYLEN);
  }
}

export class SymmetricState {
  #chainingKey: Uint8Array;
  #handshakeHash: Uint8Array;
  readonly cipher = new CipherState();

  constructor(protocolName: string) {
    const name = new TextEncoder().encode(protocolName);
    if (name.length <= HASHLEN) {
      this.#handshakeHash = new Uint8Array(HASHLEN);
      this.#handshakeHash.set(name);
    } else {
      this.#handshakeHash = hash(name);
    }
    this.#chainingKey = this.#handshakeHash;
  }

  get handshakeHash(): Uint8Array {
    return this.#handshakeHash;
  }

  mixKey(inputKeyMaterial: Uint8Array): void {
    const [chainingKey, tempKey] = hkdf(this.#chainingKey, inputKeyMaterial, 2);
    this.#chainingKey = chainingKey;
    this.cipher.initializeKey(tempKey.subarray(0, KEYLEN));
  }

  mixHash(data: Uint8Array): void {
    this.#handshakeHash = hash(concatBytes(this.#handshakeHash, data));
  }

  mixKeyAndHash(inputKeyMaterial: Uint8Array): void {
    const [chainingKey, tempHash, tempKey] = hkdf(this.#chainingKey, inputKeyMaterial, 3);
    this.#chainingKey = chainingKey;
    this.mixHash(tempHash);
    this.cipher.initializeKey(tempKey.subarray(0, KEYLEN));
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encryptWithAd(this.#handshakeHash, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decryptWithAd(this.#handshakeHash, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [key1, key2] = hkdf(this.#chainingKey, EMPTY, 2);
    return [new CipherState(key1.subarray(0, KEYLEN)), new CipherState(key2.subarray(0, KEYLEN))];
  }
}
