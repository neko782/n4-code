// @effect-diagnostics extendsNativeError:off globalTimers:off - Plain runtime shared with the React Native proxy, outside any Effect runtime.
import {
  acceptTls,
  connectTls,
  TlsHandshakeError,
  type TlsBackend,
  type TlsConnection,
} from "@t3tools/n4-tls";

import { carrierBytes, MuxSession, type CarrierSocket, type MuxStream } from "./mux.ts";
import { equalBytes } from "@noble/ciphers/utils.js";
import { randomBytes } from "@noble/hashes/utils.js";

import {
  decodeJson,
  encodeJson,
  encodePairingHello,
  encodePairingNonce,
  isPairingAck,
  PAIRING_ACK,
  PAIRING_APPROVAL_TIMEOUT_MS,
  PAIRING_NONCE_LEN,
  pairingCommit,
  pairingConfirmationCode,
  pairingExporter,
  parsePairingHello,
  parsePairingNonce,
  type PairingRequest,
} from "./pairing.ts";
import { CARRIER_CHUNK_LEN, encodeMessage, MessageReader } from "./protocol.ts";

interface Terminable {
  terminate?: () => void;
}

/** Drops the WebSocket without a close frame. */
function drop(socket: CarrierSocket): void {
  const terminate = (socket as CarrierSocket & Terminable).terminate;
  if (typeof terminate === "function") terminate.call(socket);
  else socket.close();
}

/** The other end answered, but the two did not agree on a connection or finish pairing. */
export class HandshakeFailedError extends Error {
  override readonly name = "HandshakeFailedError";
}

/** The WebSocket never opened, so nothing reached the gateway. */
export class ConnectFailedError extends Error {
  override readonly name = "ConnectFailedError";
}

/** Returns `length` bytes from the platform's secure random generator. */
export type RandomBytes = (length: number) => Uint8Array;

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : "handshake failed");

/** Runs TLS over a WebSocket: one binary message per chunk of ciphertext, in either direction. */
function overWebSocket(
  socket: CarrierSocket,
  open: (carrier: { send: (bytes: Uint8Array) => void; close: () => void }) => TlsConnection,
): TlsConnection {
  socket.binaryType = "arraybuffer";
  const connection = open({
    // TLS may flush many records at once; carrier messages stay well under peers' maxPayload.
    send: (bytes) => {
      for (let offset = 0; offset < bytes.length; offset += CARRIER_CHUNK_LEN) {
        if (socket.readyState !== 1) return;
        socket.send(bytes.subarray(offset, offset + CARRIER_CHUNK_LEN));
      }
    },
    close: () => socket.close(1000),
  });
  socket.addEventListener("message", (event) => {
    try {
      connection.receive(carrierBytes(event.data));
    } catch {
      drop(socket);
      connection.carrierClosed();
    }
  });
  socket.addEventListener("close", () => connection.carrierClosed());
  socket.addEventListener("error", () => {
    drop(socket);
    connection.carrierClosed();
  });
  return connection;
}

/** Waits for a client WebSocket to open, then starts TLS on it. */
function whenOpen(socket: CarrierSocket, start: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.readyState === 1) {
      start();
      resolve();
      return;
    }
    socket.addEventListener("open", () => {
      start();
      resolve();
    });
    socket.addEventListener("close", () => reject(new ConnectFailedError("connection closed")));
    socket.addEventListener("error", () => reject(new ConnectFailedError("connection error")));
  });
}

export interface ConnectClientOptions {
  /** A freshly created WebSocket to the gateway; it may still be connecting. */
  readonly socket: CarrierSocket;
  readonly backend: TlsBackend;
  /** The device id, which is its PSK identity. */
  readonly identity: string;
  readonly psk: Uint8Array;
  readonly timeoutMs?: number | undefined;
  readonly onControl?: ((message: unknown) => void) | undefined;
  readonly onClose?: ((reason: string) => void) | undefined;
}

export async function connectClient(options: ConnectClientOptions): Promise<MuxSession> {
  let connection: TlsConnection | undefined;
  await whenOpen(options.socket, () => {
    connection = overWebSocket(options.socket, (carrier) =>
      connectTls({
        backend: options.backend,
        carrier,
        identity: options.identity,
        psk: options.psk,
        timeoutMs: options.timeoutMs,
      }),
    );
  });
  const live = connection!;
  await live.secure.catch((error: unknown) => {
    throw new HandshakeFailedError(reasonOf(error));
  });
  return new MuxSession({
    role: "client",
    connection: live,
    onControl: options.onControl,
    onClose: options.onClose,
  });
}

export interface AuthorizedPeer {
  readonly psk: Uint8Array;
  /** The handshake finished, which proves the device holds this PSK. */
  readonly onConfirmed?: ((session: MuxSession) => void) | undefined;
  readonly onClose?: ((reason: string) => void) | undefined;
}

export interface AcceptClientOptions {
  /** An open server-side WebSocket. */
  readonly socket: CarrierSocket;
  readonly backend: TlsBackend;
  /**
   * The peer for a PSK identity, or undefined to refuse it. Must answer synchronously. It is
   * asked again once the handshake finishes, so a revoke or pause during it still refuses.
   */
  readonly authorize: (identity: string) => AuthorizedPeer | undefined;
  /** The identity the client presented, before the handshake finishes. */
  readonly onIdentity?: ((identity: string) => void) | undefined;
  readonly onStream: (stream: MuxStream) => void;
  readonly timeoutMs?: number | undefined;
}

/** Resolves with the session, or undefined when the client was refused. */
export async function acceptClient(options: AcceptClientOptions): Promise<MuxSession | undefined> {
  let psk: Uint8Array | undefined;
  const connection = overWebSocket(options.socket, (carrier) =>
    acceptTls({
      backend: options.backend,
      carrier,
      timeoutMs: options.timeoutMs,
      lookup: (identity) => {
        options.onIdentity?.(identity);
        psk = options.authorize(identity)?.psk;
        return psk;
      },
    }),
  );
  const info = await connection.secure.catch(() => undefined);
  // The device may hold its Finished back across a revoke or pause, so the lookup's answer is
  // stale by now: only a peer still authorized with the very PSK it proved gets a session.
  const identity = info?.identity;
  const peer = identity !== undefined && psk ? options.authorize(identity) : undefined;
  if (!psk || !peer || !equalBytes(peer.psk, psk)) {
    drop(options.socket);
    connection.close();
    return undefined;
  }
  const session = new MuxSession({
    role: "gateway",
    connection,
    identity,
    onStream: options.onStream,
    onClose: peer.onClose,
  });
  peer.onConfirmed?.(session);
  return session;
}

/** Messages over a finished TLS connection, read one at a time. */
function receiveMessages(connection: TlsConnection) {
  const reader = new MessageReader();
  const queued: Uint8Array[] = [];
  let waiter: ((message: Uint8Array | undefined) => void) | undefined;
  let ended = false;
  let markClosed = () => undefined as void;
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const end = () => {
    ended = true;
    markClosed();
    waiter?.(undefined);
    waiter = undefined;
  };
  connection.onData = (plaintext) => {
    try {
      queued.push(...reader.push(plaintext));
    } catch {
      connection.close();
      end();
      return;
    }
    if (waiter && queued.length > 0) {
      const wake = waiter;
      waiter = undefined;
      wake(queued.shift());
    }
  };
  connection.onClose = end;
  return {
    /** Settles when the connection ends. */
    closed,
    /** The next message as JSON; rejects when the connection ends or it doesn't come in time. */
    next: (timeoutMs: number, what: string) =>
      new Promise<unknown>((resolve, reject) => {
        const settle = (message: Uint8Array | undefined) => {
          clearTimeout(timer);
          if (message === undefined) {
            reject(new HandshakeFailedError(`the pairing connection closed before ${what}`));
            return;
          }
          try {
            resolve(decodeJson(message));
          } catch {
            reject(new HandshakeFailedError(`invalid ${what}`));
          }
        };
        const timer = setTimeout(() => {
          waiter = undefined;
          reject(new HandshakeFailedError(`no ${what} in time`));
        }, timeoutMs);
        if (queued.length > 0) settle(queued.shift());
        else if (ended) settle(undefined);
        else waiter = settle;
      }),
  };
}

const sendJson = (connection: TlsConnection, bytes: Uint8Array) =>
  connection.write(encodeMessage(bytes));

/** The exporter, or a handshake failure when the connection ended since it was secured. */
function exporterOf(connection: TlsConnection): Uint8Array {
  try {
    return pairingExporter(connection);
  } catch (error) {
    throw new HandshakeFailedError(reasonOf(error));
  }
}

// Each pairing step after the handshake is one round trip; the owner's decision is the only wait.
const PAIRING_STEP_MS = 5_000;
// The device saves the server's keys before it confirms; that is a few local writes.
const PAIRING_ACK_MS = 10_000;

export interface PairClientOptions<T> {
  /** A freshly created WebSocket to the gateway's pairing path; it may still be connecting. */
  readonly socket: CarrierSocket;
  readonly backend: TlsBackend;
  /** Injected because React Native has no `crypto.getRandomValues`, which noble's needs. */
  readonly randomBytes: RandomBytes;
  readonly identity: string;
  readonly psk: Uint8Array;
  /** The device's name, as the owner sees it. */
  readonly name: string;
  readonly timeoutMs?: number | undefined;
  /** The connection's confirmation code, for the device to show while the owner decides. */
  readonly onConfirmationCode?: ((code: string) => void) | undefined;
  /**
   * Handles the server's reply: saves the keys, or throws for a refusal. The device confirms
   * the pairing only once this resolves; the server forgets a device that never confirms.
   */
  readonly save: (reply: unknown) => Promise<T>;
  /** Undoes `save` when the confirmation can't be sent, since the server then forgets it. */
  readonly discard?: (() => Promise<void>) | undefined;
}

// The server answers within its approval timeout; this only catches a connection that went silent.
const PAIRING_REPLY_TIMEOUT_MS = PAIRING_APPROVAL_TIMEOUT_MS + 30_000;

/**
 * Proves the pairing code over TLS, commits to a nonce, swaps nonces, shows the code, then waits
 * for the owner's answer and confirms once `save` kept it.
 */
export async function pairClient<T>(options: PairClientOptions<T>): Promise<T> {
  let connection: TlsConnection | undefined;
  await whenOpen(options.socket, () => {
    connection = overWebSocket(options.socket, (carrier) =>
      connectTls({
        backend: options.backend,
        carrier,
        identity: options.identity,
        psk: options.psk,
        timeoutMs: options.timeoutMs,
      }),
    );
  });
  const live = connection!;
  await live.secure.catch((error: unknown) => {
    throw new HandshakeFailedError(reasonOf(error));
  });
  const messages = receiveMessages(live);
  try {
    const deviceNonce = options.randomBytes(PAIRING_NONCE_LEN);
    sendJson(live, encodePairingHello({ name: options.name, commit: pairingCommit(deviceNonce) }));
    const serverNonce = parsePairingNonce(
      await messages.next(PAIRING_STEP_MS, "the server's nonce"),
    );
    if (!serverNonce) throw new HandshakeFailedError("invalid server nonce");
    const code = pairingConfirmationCode(exporterOf(live), deviceNonce, serverNonce);
    sendJson(live, encodePairingNonce(deviceNonce));
    options.onConfirmationCode?.(code);
    const reply = await messages.next(PAIRING_REPLY_TIMEOUT_MS, "the server's answer");
    const saved = await options.save(reply);
    try {
      sendJson(live, encodeJson(PAIRING_ACK));
    } catch (error) {
      await options.discard?.();
      throw new HandshakeFailedError(reasonOf(error));
    }
    return saved;
  } catch (error) {
    throw error instanceof TlsHandshakeError ? new HandshakeFailedError(reasonOf(error)) : error;
  } finally {
    live.onClose = undefined;
    live.close();
  }
}

/** What the server knows about a pairing connection while its owner decides. */
export interface PairingContext {
  /** The confirmation code the device shows for this connection. */
  readonly code: string;
  /** Settles when the device disconnects. */
  readonly closed: Promise<void>;
  /** Sends a refusal and ends the connection. */
  readonly refuse: (reply: Uint8Array) => void;
  /** Sends the device its keys; true once it confirmed it saved them, in time. */
  readonly deliver: (reply: Uint8Array) => Promise<boolean>;
}

export interface AcceptPairingOptions {
  /** An open server-side WebSocket on the pairing path. */
  readonly socket: CarrierSocket;
  readonly backend: TlsBackend;
  readonly identity: string;
  readonly psk: Uint8Array;
  /** Spends the code for a device that proved it and committed to a nonce; false drops it. */
  readonly claim: () => Promise<boolean>;
  /** Asks the owner, then answers through the context; ending without an answer drops the device. */
  readonly handle: (request: PairingRequest, context: PairingContext) => Promise<void>;
  /** The handshake finished, so the device proved the pairing code. */
  readonly onSecured?: (() => void) | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Resolves true when the device was answered, false when it was dropped. Never rejects. */
export async function acceptPairing(options: AcceptPairingOptions): Promise<boolean> {
  const connection = overWebSocket(options.socket, (carrier) =>
    acceptTls({
      backend: options.backend,
      carrier,
      timeoutMs: options.timeoutMs,
      lookup: (identity) => (identity === options.identity ? options.psk : undefined),
    }),
  );
  try {
    await connection.secure;
    options.onSecured?.();
    const messages = receiveMessages(connection);
    const hello = parsePairingHello(await messages.next(PAIRING_STEP_MS, "the pairing request"));
    if (!hello || !(await options.claim())) throw new HandshakeFailedError("refused");
    const serverNonce = randomBytes(PAIRING_NONCE_LEN);
    sendJson(connection, encodePairingNonce(serverNonce));
    const deviceNonce = parsePairingNonce(
      await messages.next(PAIRING_STEP_MS, "the device's nonce"),
    );
    if (!deviceNonce || !equalBytes(pairingCommit(deviceNonce), hello.commit)) {
      throw new HandshakeFailedError("the device's nonce does not match its commitment");
    }
    const code = pairingConfirmationCode(exporterOf(connection), deviceNonce, serverNonce);
    let answered = false;
    await options.handle(
      { name: hello.name },
      {
        code,
        closed: messages.closed,
        refuse: (reply) => {
          answered = true;
          try {
            sendJson(connection, reply);
          } finally {
            connection.close();
          }
        },
        deliver: async (reply) => {
          answered = true;
          try {
            sendJson(connection, reply);
            return isPairingAck(await messages.next(PAIRING_ACK_MS, "the device's confirmation"));
          } catch {
            return false;
          } finally {
            connection.close();
          }
        },
      },
    );
    if (!answered) throw new HandshakeFailedError("refused");
    return true;
  } catch {
    drop(options.socket);
    connection.close();
    return false;
  }
}
