// @effect-diagnostics extendsNativeError:off globalTimers:off - Plain runtime shared with the React Native proxy, outside any Effect runtime.
import { acceptTls, connectTls, type TlsBackend, type TlsConnection } from "@t3tools/n4-tls";

import { carrierBytes, MuxSession, type CarrierSocket, type MuxStream } from "./mux.ts";
import { PAIRING_APPROVAL_TIMEOUT_MS, pairingConfirmationCode } from "./pairing.ts";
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

export class HandshakeFailedError extends Error {
  override readonly name = "HandshakeFailedError";
}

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
    socket.addEventListener("close", () => reject(new HandshakeFailedError("connection closed")));
    socket.addEventListener("error", () => reject(new HandshakeFailedError("connection error")));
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
  /** The peer for a PSK identity, or undefined to refuse it. Must answer synchronously. */
  readonly authorize: (identity: string) => AuthorizedPeer | undefined;
  readonly onStream: (stream: MuxStream) => void;
  readonly timeoutMs?: number | undefined;
}

/** Resolves with the session, or undefined when the client was refused. */
export async function acceptClient(options: AcceptClientOptions): Promise<MuxSession | undefined> {
  let peer: AuthorizedPeer | undefined;
  const connection = overWebSocket(options.socket, (carrier) =>
    acceptTls({
      backend: options.backend,
      carrier,
      timeoutMs: options.timeoutMs,
      lookup: (identity) => {
        peer = options.authorize(identity);
        return peer?.psk;
      },
    }),
  );
  const info = await connection.secure.catch(() => undefined);
  if (!info || !peer) {
    drop(options.socket);
    return undefined;
  }
  const authorized = peer;
  const session = new MuxSession({
    role: "gateway",
    connection,
    identity: info.identity,
    onStream: options.onStream,
    onClose: authorized.onClose,
  });
  authorized.onConfirmed?.(session);
  return session;
}

/** One request and one reply over a finished TLS connection. */
function exchangeOnce(connection: TlsConnection, onMessage: (message: Uint8Array) => void): void {
  const reader = new MessageReader();
  connection.onData = (plaintext) => {
    try {
      const [message] = reader.push(plaintext);
      if (message) onMessage(message);
    } catch {
      connection.close();
    }
  };
}

export interface PairClientOptions {
  /** A freshly created WebSocket to the gateway's pairing path; it may still be connecting. */
  readonly socket: CarrierSocket;
  readonly backend: TlsBackend;
  readonly identity: string;
  readonly psk: Uint8Array;
  readonly request: Uint8Array;
  readonly timeoutMs?: number | undefined;
  /** The connection's confirmation code, for the device to show while the owner decides. */
  readonly onConfirmationCode?: ((code: string) => void) | undefined;
}

// The server answers within its approval timeout; this only catches a connection that went silent.
const PAIRING_REPLY_TIMEOUT_MS = PAIRING_APPROVAL_TIMEOUT_MS + 30_000;

/** Proves the pairing code over TLS, sends one request and resolves with the server's reply. */
export async function pairClient(options: PairClientOptions): Promise<Uint8Array> {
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
  options.onConfirmationCode?.(pairingConfirmationCode(live));
  return new Promise((resolve, reject) => {
    const silent = setTimeout(() => {
      live.onClose = undefined;
      live.close();
      reject(new HandshakeFailedError("the server did not answer"));
    }, PAIRING_REPLY_TIMEOUT_MS);
    exchangeOnce(live, (reply) => {
      clearTimeout(silent);
      live.onClose = undefined;
      live.close();
      resolve(reply);
    });
    live.onClose = () => {
      clearTimeout(silent);
      reject(new HandshakeFailedError("the server closed the pairing connection"));
    };
    live.write(encodeMessage(options.request));
  });
}

/** What the server knows about a pairing connection while its owner decides. */
export interface PairingContext {
  /** The confirmation code the device shows for this connection. */
  readonly code: string;
  /** Settles when the device disconnects. */
  readonly closed: Promise<void>;
}

export interface AcceptPairingOptions {
  /** An open server-side WebSocket on the pairing path. */
  readonly socket: CarrierSocket;
  readonly backend: TlsBackend;
  readonly identity: string;
  readonly psk: Uint8Array;
  /** Called once the device proved it holds the code; undefined drops it without a reply. */
  readonly handle: (
    request: Uint8Array,
    context: PairingContext,
  ) => Promise<Uint8Array | undefined>;
  readonly timeoutMs?: number | undefined;
}

/** Resolves true when the device was answered, false when it was dropped. */
export async function acceptPairing(options: AcceptPairingOptions): Promise<boolean> {
  const connection = overWebSocket(options.socket, (carrier) =>
    acceptTls({
      backend: options.backend,
      carrier,
      timeoutMs: options.timeoutMs,
      lookup: (identity) => (identity === options.identity ? options.psk : undefined),
    }),
  );
  if (!(await connection.secure.then(() => true).catch(() => false))) {
    drop(options.socket);
    return false;
  }
  const code = pairingConfirmationCode(connection);
  let markClosed = () => undefined as void;
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  return new Promise((resolve) => {
    let handled = false;
    connection.onClose = () => {
      markClosed();
      if (!handled) resolve(false);
    };
    exchangeOnce(connection, (request) => {
      if (handled) return;
      handled = true;
      options
        .handle(request, { code, closed })
        .then((reply) => {
          if (!reply) throw new Error("refused");
          connection.write(encodeMessage(reply));
          connection.close();
          resolve(true);
        })
        .catch(() => {
          drop(options.socket);
          connection.close();
          resolve(false);
        });
    });
  });
}
