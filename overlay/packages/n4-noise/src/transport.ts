import type { HandshakeResult } from "./handshake.ts";
import { EMPTY, MAX_MESSAGE_LEN, NoiseError, TAGLEN } from "./primitives.ts";
import type { CipherState } from "./symmetric.ts";

export const MAX_PLAINTEXT_LEN = MAX_MESSAGE_LEN - TAGLEN;
export const DEFAULT_REKEY_INTERVAL = 2 ** 16;

export interface TransportOptions {
  // Both peers rekey a direction after every `rekeyInterval` messages in it, so they must agree.
  readonly rekeyInterval?: number | undefined;
}

/**
 * One established Noise session over an ordered, reliable carrier (a WebSocket). Frames carry no
 * nonce: each side counts, so a replayed, dropped, reordered, or reflected frame fails
 * authentication. Any failure closes the session for good.
 */
export class NoiseTransport {
  readonly handshakeHash: Uint8Array;
  readonly remoteStaticKey: Uint8Array | null;
  readonly #send: CipherState;
  readonly #receive: CipherState;
  readonly #rekeyInterval: number;
  #closed = false;

  constructor(result: HandshakeResult, options: TransportOptions = {}) {
    this.handshakeHash = result.handshakeHash;
    this.remoteStaticKey = result.remoteStaticKey;
    this.#send = result.send;
    this.#receive = result.receive;
    this.#rekeyInterval = options.rekeyInterval ?? DEFAULT_REKEY_INTERVAL;
    if (!Number.isInteger(this.#rekeyInterval) || this.#rekeyInterval < 1) {
      throw new NoiseError("state", "rekeyInterval must be a positive integer");
    }
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  encrypt(plaintext: Uint8Array): Uint8Array {
    this.#assertOpen();
    if (plaintext.length > MAX_PLAINTEXT_LEN) throw new NoiseError("length", "frame too long");
    const ciphertext = this.#send.encryptWithAd(EMPTY, plaintext);
    this.#maybeRekey(this.#send);
    return ciphertext;
  }

  decrypt(ciphertext: Uint8Array): Uint8Array {
    this.#assertOpen();
    try {
      if (ciphertext.length > MAX_MESSAGE_LEN) throw new NoiseError("length", "frame too long");
      const plaintext = this.#receive.decryptWithAd(EMPTY, ciphertext);
      this.#maybeRekey(this.#receive);
      return plaintext;
    } catch (error) {
      this.#closed = true;
      throw error;
    }
  }

  close(): void {
    this.#closed = true;
  }

  #maybeRekey(cipher: CipherState): void {
    if (cipher.nonce % this.#rekeyInterval === 0) cipher.rekey();
  }

  #assertOpen(): void {
    if (this.#closed) throw new NoiseError("state", "transport closed");
  }
}
