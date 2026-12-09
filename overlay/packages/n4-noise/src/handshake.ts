import { hasPsk, PATTERNS, protocolName, type PatternName, type Token } from "./patterns.ts";
import {
  concatBytes,
  defaultRandom,
  dh,
  DHLEN,
  EMPTY,
  generateKeyPair,
  KEM_CIPHERTEXT_LEN,
  KEM_PUBLIC_KEY_LEN,
  kemDecapsulate,
  kemEncapsulate,
  kemKeyPair,
  MAX_MESSAGE_LEN,
  NoiseError,
  PSKLEN,
  TAGLEN,
  type KeyPair,
  type RandomBytes,
} from "./primitives.ts";
import { CipherState, SymmetricState } from "./symmetric.ts";

export interface HandshakeOptions {
  readonly pattern: PatternName;
  readonly initiator: boolean;
  readonly prologue?: Uint8Array | undefined;
  readonly staticKeyPair?: KeyPair | undefined;
  readonly remoteStaticKey?: Uint8Array | undefined;
  // The IK responder learns which PSK to use only after reading message 1; see `setPsk`.
  readonly psk?: Uint8Array | undefined;
  readonly random?: RandomBytes | undefined;
  // Fixed ephemeral for published test vectors only.
  readonly ephemeralKeyPair?: KeyPair | undefined;
}

export interface HandshakeResult {
  readonly send: CipherState;
  readonly receive: CipherState;
  readonly handshakeHash: Uint8Array;
  readonly remoteStaticKey: Uint8Array | null;
}

class MessageReader {
  readonly bytes: Uint8Array;
  #offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  take(length: number): Uint8Array {
    if (this.#offset + length > this.bytes.length) {
      throw new NoiseError("length", "handshake message too short");
    }
    const out = this.bytes.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return out;
  }

  rest(): Uint8Array {
    return this.take(this.bytes.length - this.#offset);
  }
}

export class HandshakeState {
  readonly #pattern: (typeof PATTERNS)[PatternName];
  readonly #initiator: boolean;
  readonly #symmetric: SymmetricState;
  readonly #random: RandomBytes;
  readonly #usesPsk: boolean;
  readonly #staticKeyPair: KeyPair | null;
  #ephemeralKeyPair: KeyPair | null;
  #kemKeyPair: KeyPair | null = null;
  #remoteStaticKey: Uint8Array | null;
  #remoteEphemeralKey: Uint8Array | null = null;
  #remoteKemPublicKey: Uint8Array | null = null;
  #psk: Uint8Array | null = null;
  #messageIndex = 0;
  #failed = false;

  constructor(options: HandshakeOptions) {
    this.#pattern = PATTERNS[options.pattern];
    this.#initiator = options.initiator;
    this.#random = options.random ?? defaultRandom;
    this.#usesPsk = hasPsk(this.#pattern);
    this.#staticKeyPair = options.staticKeyPair ?? null;
    this.#ephemeralKeyPair = options.ephemeralKeyPair ?? null;
    this.#remoteStaticKey = options.remoteStaticKey ?? null;
    if (options.psk !== undefined) this.setPsk(options.psk);

    this.#symmetric = new SymmetricState(protocolName(this.#pattern));
    this.#symmetric.mixHash(options.prologue ?? EMPTY);
    for (const token of this.#pattern.responderPreMessage) {
      if (token === "s") {
        const key = this.#initiator ? this.#remoteStaticKey : this.#staticKeyPair?.publicKey;
        if (!key) throw new NoiseError("key", "pattern needs the responder static key up front");
        this.#symmetric.mixHash(key);
      }
    }
  }

  get protocolName(): string {
    return protocolName(this.#pattern);
  }

  get handshakeHash(): Uint8Array {
    return this.#symmetric.handshakeHash;
  }

  get remoteStaticKey(): Uint8Array | null {
    return this.#remoteStaticKey;
  }

  get isComplete(): boolean {
    return this.#messageIndex >= this.#pattern.messages.length;
  }

  get isMyTurn(): boolean {
    return !this.isComplete && this.#messageIndex % 2 === (this.#initiator ? 0 : 1);
  }

  setPsk(psk: Uint8Array): void {
    if (!this.#usesPsk) throw new NoiseError("psk", "pattern has no psk token");
    if (psk.length !== PSKLEN) throw new NoiseError("psk", "PSK must be 32 bytes");
    this.#psk = psk;
  }

  writeMessage(payload: Uint8Array = EMPTY): Uint8Array {
    return this.#guard(() => {
      if (!this.isMyTurn) throw new NoiseError("state", "not this side's turn to write");
      const parts: Uint8Array[] = [];
      for (const token of this.#tokens()) parts.push(this.#writeToken(token));
      parts.push(this.#symmetric.encryptAndHash(payload));
      const message = concatBytes(...parts);
      if (message.length > MAX_MESSAGE_LEN) throw new NoiseError("length", "message too long");
      this.#messageIndex++;
      return message;
    });
  }

  readMessage(message: Uint8Array): Uint8Array {
    return this.#guard(() => {
      if (this.isComplete || this.isMyTurn) {
        throw new NoiseError("state", "not this side's turn to read");
      }
      if (message.length > MAX_MESSAGE_LEN) throw new NoiseError("length", "message too long");
      const reader = new MessageReader(message);
      for (const token of this.#tokens()) this.#readToken(token, reader);
      const payload = this.#symmetric.decryptAndHash(reader.rest());
      this.#messageIndex++;
      return payload;
    });
  }

  split(): HandshakeResult {
    if (this.#failed || !this.isComplete) throw new NoiseError("state", "handshake not complete");
    const [initiatorToResponder, responderToInitiator] = this.#symmetric.split();
    return {
      send: this.#initiator ? initiatorToResponder : responderToInitiator,
      receive: this.#initiator ? responderToInitiator : initiatorToResponder,
      handshakeHash: this.#symmetric.handshakeHash,
      remoteStaticKey: this.#remoteStaticKey,
    };
  }

  #guard<A>(run: () => A): A {
    if (this.#failed) throw new NoiseError("state", "handshake already failed");
    try {
      return run();
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }

  #tokens(): ReadonlyArray<Token> {
    return this.#pattern.messages[this.#messageIndex] ?? [];
  }

  #encryptedLength(length: number): number {
    return length + (this.#symmetric.cipher.hasKey() ? TAGLEN : 0);
  }

  #writeToken(token: Token): Uint8Array {
    const symmetric = this.#symmetric;
    switch (token) {
      case "e": {
        this.#ephemeralKeyPair ??= generateKeyPair(this.#random);
        const publicKey = this.#ephemeralKeyPair.publicKey;
        symmetric.mixHash(publicKey);
        if (this.#usesPsk) symmetric.mixKey(publicKey);
        return publicKey;
      }
      case "s":
        return symmetric.encryptAndHash(this.#requireStatic().publicKey);
      case "e1":
        this.#kemKeyPair = kemKeyPair(this.#random);
        return symmetric.encryptAndHash(this.#kemKeyPair.publicKey);
      case "ekem1": {
        if (!this.#remoteKemPublicKey) throw new NoiseError("state", "ekem1 before e1");
        const { cipherText, sharedSecret } = kemEncapsulate(this.#remoteKemPublicKey, this.#random);
        const encrypted = symmetric.encryptAndHash(cipherText);
        symmetric.mixKey(sharedSecret);
        return encrypted;
      }
      default:
        this.#mixToken(token);
        return EMPTY;
    }
  }

  #readToken(token: Token, reader: MessageReader): void {
    const symmetric = this.#symmetric;
    switch (token) {
      case "e": {
        const publicKey = reader.take(DHLEN);
        this.#remoteEphemeralKey = publicKey;
        symmetric.mixHash(publicKey);
        if (this.#usesPsk) symmetric.mixKey(publicKey);
        return;
      }
      case "s":
        this.#remoteStaticKey = symmetric.decryptAndHash(reader.take(this.#encryptedLength(DHLEN)));
        return;
      case "e1":
        this.#remoteKemPublicKey = symmetric.decryptAndHash(
          reader.take(this.#encryptedLength(KEM_PUBLIC_KEY_LEN)),
        );
        return;
      case "ekem1": {
        if (!this.#kemKeyPair) throw new NoiseError("state", "ekem1 without our e1");
        const cipherText = symmetric.decryptAndHash(
          reader.take(this.#encryptedLength(KEM_CIPHERTEXT_LEN)),
        );
        symmetric.mixKey(kemDecapsulate(cipherText, this.#kemKeyPair.secretKey));
        return;
      }
      default:
        this.#mixToken(token);
    }
  }

  #mixToken(token: "ee" | "es" | "se" | "ss" | "psk"): void {
    const symmetric = this.#symmetric;
    switch (token) {
      case "ee":
        symmetric.mixKey(dh(this.#requireEphemeral(), this.#requireRemoteEphemeral()));
        return;
      case "es":
        symmetric.mixKey(
          this.#initiator
            ? dh(this.#requireEphemeral(), this.#requireRemoteStatic())
            : dh(this.#requireStatic(), this.#requireRemoteEphemeral()),
        );
        return;
      case "se":
        symmetric.mixKey(
          this.#initiator
            ? dh(this.#requireStatic(), this.#requireRemoteEphemeral())
            : dh(this.#requireEphemeral(), this.#requireRemoteStatic()),
        );
        return;
      case "ss":
        symmetric.mixKey(dh(this.#requireStatic(), this.#requireRemoteStatic()));
        return;
      case "psk":
        if (!this.#psk) throw new NoiseError("psk", "PSK not set");
        symmetric.mixKeyAndHash(this.#psk);
    }
  }

  #requireStatic(): KeyPair {
    if (!this.#staticKeyPair) throw new NoiseError("key", "static key pair missing");
    return this.#staticKeyPair;
  }

  #requireEphemeral(): KeyPair {
    if (!this.#ephemeralKeyPair) throw new NoiseError("state", "ephemeral key missing");
    return this.#ephemeralKeyPair;
  }

  #requireRemoteStatic(): Uint8Array {
    if (!this.#remoteStaticKey) throw new NoiseError("key", "remote static key missing");
    return this.#remoteStaticKey;
  }

  #requireRemoteEphemeral(): Uint8Array {
    if (!this.#remoteEphemeralKey) throw new NoiseError("state", "remote ephemeral key missing");
    return this.#remoteEphemeralKey;
  }
}
