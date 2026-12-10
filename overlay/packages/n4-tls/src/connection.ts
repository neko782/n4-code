// @effect-diagnostics globalTimers:off extendsNativeError:off - Plain runtime shared with React Native, outside any Effect runtime.
import type {
  TlsBackend,
  TlsClientOptions,
  TlsEngine,
  TlsInfo,
  TlsServerOptions,
} from "./engine.ts";

const HANDSHAKE_TIMEOUT_MS = 15_000;

export class TlsHandshakeError extends Error {
  override readonly name = "TlsHandshakeError";
}

/** Where ciphertext goes: a WebSocket, a TCP socket, a test pipe. */
export interface ByteCarrier {
  readonly send: (bytes: Uint8Array) => void;
  /** Drop the carrier; the peer learns nothing more. */
  readonly close: () => void;
}

/**
 * One TLS connection over a carrier. Feed it what the carrier receives; `secure` settles once
 * the handshake finished or failed.
 */
export interface TlsConnection {
  readonly secure: Promise<TlsInfo>;
  readonly receive: (ciphertext: Uint8Array) => void;
  /** The carrier closed under us. */
  readonly carrierClosed: () => void;
  readonly write: (plaintext: Uint8Array) => void;
  /** The engine's exporter; throws unless the handshake finished and the connection is open. */
  readonly exportKeyingMaterial: (label: string, length: number) => Uint8Array;
  readonly close: () => void;
  /** Plaintext that arrives before this is set is kept and delivered when it is. */
  onData: ((plaintext: Uint8Array) => void) | undefined;
  onClose: ((reason: string) => void) | undefined;
}

interface OpenOptions {
  readonly backend: TlsBackend;
  readonly carrier: ByteCarrier;
  readonly timeoutMs?: number | undefined;
}

function open(
  options: OpenOptions,
  start: (handlers: Parameters<TlsBackend["client"]>[1]) => TlsEngine,
): TlsConnection {
  let settle: { resolve: (info: TlsInfo) => void; reject: (error: Error) => void } | undefined;
  const secure = new Promise<TlsInfo>((resolve, reject) => {
    settle = { resolve, reject };
  });
  // Callers that only use `onClose` must not see an unhandled rejection.
  secure.catch(() => undefined);
  let closed = false;
  let closing = false;
  let engine: TlsEngine | undefined;
  const pendingInput: Uint8Array[] = [];
  // The peer may send right behind its Finished, before the caller has attached `onData`.
  const unread: Uint8Array[] = [];
  let onData: ((plaintext: Uint8Array) => void) | undefined;

  const end = (reason: string) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    engine?.close();
    options.carrier.close();
    if (settle) {
      settle.reject(new TlsHandshakeError(reason));
      settle = undefined;
    }
    connection.onClose?.(reason);
  };
  const timer = setTimeout(
    () => end("handshake timed out"),
    options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS,
  );

  const connection: TlsConnection = {
    secure,
    receive: (ciphertext) => {
      if (closed) return;
      if (engine) engine.receive(ciphertext);
      else pendingInput.push(ciphertext);
    },
    carrierClosed: () => end("carrier closed"),
    write: (plaintext) => {
      if (closed || closing || settle) throw new TlsHandshakeError("not connected");
      engine?.write(plaintext);
    },
    exportKeyingMaterial: (label, length) => {
      if (closed || settle || !engine) throw new TlsHandshakeError("not connected");
      return engine.exportKeyingMaterial(label, length);
    },
    close: () => {
      if (closed || closing) return;
      closing = true;
      if (engine) engine.close();
      else end("closed");
    },
    get onData() {
      return onData;
    },
    set onData(handler) {
      onData = handler;
      // oxlint-disable-next-line no-unmodified-loop-condition -- The handler may close or replace itself.
      while (onData && unread.length > 0 && !closed) onData(unread.shift()!);
    },
    onClose: undefined,
  };

  engine = start({
    ciphertext: (bytes) => {
      if (!closed) options.carrier.send(bytes);
    },
    plaintext: (bytes) => {
      if (closed) return;
      if (onData) onData(bytes);
      else unread.push(bytes);
    },
    secure: (info) => {
      clearTimeout(timer);
      settle?.resolve(info);
      settle = undefined;
    },
    closed: (error) => end(error ?? (closing ? "closed" : "closed by peer")),
  });
  for (const bytes of pendingInput.splice(0)) engine.receive(bytes);
  return connection;
}

export const connectTls = (options: OpenOptions & TlsClientOptions): TlsConnection =>
  open(options, (handlers) => options.backend.client(options, handlers));

export const acceptTls = (options: OpenOptions & TlsServerOptions): TlsConnection =>
  open(options, (handlers) => options.backend.server(options, handlers));
