import type { TlsBackend } from "@t3tools/n4-tls";

import { connectClient } from "./handshake.ts";
import type { CarrierSocket, MuxSession, MuxStream } from "./mux.ts";

/** The part of a TCP socket the proxy uses; Node's `net.Socket` and react-native-tcp-socket fit. */
export interface ProxiedSocket {
  write(bytes: Uint8Array, callback: () => void): unknown;
  end(): unknown;
  destroy(): unknown;
  pause(): unknown;
  resume(): unknown;
  readonly destroyed: boolean;
  on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: "end" | "close" | "error", listener: () => void): unknown;
}

const toBytes = (chunk: Uint8Array | string) =>
  typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;

/** The carrier under a session, as far as a bridged socket needs to know. */
export interface CarrierPressure {
  /** True when the carrier is backed up; then `resume` runs once it has drained. */
  readonly full: (resume: () => void) => boolean;
}

/**
 * Pipes a TCP socket through a mux stream both ways, with the stream's window as backpressure,
 * and the carrier's send buffer too when `carrier` is given.
 */
export function bridgeSocket(
  stream: MuxStream,
  socket: ProxiedSocket,
  carrier?: CarrierPressure,
): void {
  let carrierFull = false;
  let windowFull = false;
  const resume = () => {
    if (!carrierFull && !windowFull) socket.resume();
  };
  stream.onData = (bytes) => {
    socket.write(bytes, () => stream.consumed(bytes.length));
  };
  stream.onEnd = () => socket.end();
  stream.onDrain = () => {
    windowFull = false;
    resume();
  };
  stream.onClose = (error) => {
    if (error) socket.destroy();
  };
  const carrierDrained = () => {
    carrierFull = false;
    resume();
  };
  socket.on("data", (chunk) => {
    if (!stream.write(toBytes(chunk))) windowFull = true;
    if (!carrierFull && carrier?.full(carrierDrained)) carrierFull = true;
    if (windowFull || carrierFull) socket.pause();
  });
  socket.on("end", () => stream.end());
  socket.on("close", () => {
    if (!stream.isClosed) stream.reset();
  });
  socket.on("error", () => stream.reset());
}

export interface ProxySessionOptions {
  /** The gateway's WebSocket URL (`ws://` on a LAN, `wss://` through a tunnel), read per session. */
  readonly url: string | (() => string | Promise<string>);
  readonly createSocket: (url: string) => CarrierSocket;
  readonly backend: TlsBackend;
  /** This device's id on that server, its PSK identity. */
  readonly identity: string;
  readonly psk: Uint8Array;
  /** A notice from the gateway, such as a rotated directory key. */
  readonly onControl?: ((message: unknown) => void) | undefined;
  readonly onSessionClosed?: ((reason: string) => void) | undefined;
  /** When `triedUrl` fails or is slow: every other address the gateway may have now. */
  readonly relocate?: ((triedUrl: string) => Promise<ReadonlyArray<string>>) | undefined;
  /** The session opened at the address `relocate` gave: persist it only now. */
  readonly onRelocated?: ((url: string) => void) | undefined;
}

export interface ProxySessions {
  /** Bridges a freshly accepted loopback socket into the shared session, opening it if needed. */
  readonly attach: (socket: ProxiedSocket) => void;
  /**
   * Keeps the current session only if the gateway still answers on it, as after an app resume.
   * Connections made meanwhile wait for the verdict rather than land in a dead session.
   */
  readonly check: () => void;
  /** Drops the current session so the next connection opens a new one. */
  readonly reset: (reason: string) => void;
  /** Whether a session is open now. */
  readonly isOpen: () => boolean;
}

// An address on a network this device has left often swallows connects instead of refusing them.
const RELOCATE_AFTER_MS = 2_500;

/** `Promise.any`, which not every React Native engine has; rejects with the last failure. */
const firstSuccess = <T>(attempts: ReadonlyArray<Promise<T>>): Promise<T> =>
  new Promise((resolve, reject) => {
    let left = attempts.length;
    if (left === 0) reject(new Error("no address to try"));
    for (const attempt of attempts) {
      attempt.then(resolve, (error: unknown) => {
        left -= 1;
        if (left === 0) reject(error);
      });
    }
  });

/**
 * One TLS session shared by every loopback connection. It opens on first use and again after
 * it drops, so the app's own reconnects drive recovery.
 */
export function createProxySessions(options: ProxySessionOptions): ProxySessions {
  let session: Promise<MuxSession> | undefined;
  let established: MuxSession | undefined;
  let checking: Promise<unknown> | undefined;

  const current = (): Promise<MuxSession> => {
    if (session) return session;
    const sockets = new Map<string, CarrierSocket>();
    let winner: MuxSession | undefined;
    const connect = async (url: string): Promise<MuxSession> => {
      const socket = options.createSocket(url);
      sockets.set(url, socket);
      let live: MuxSession | undefined;
      live = await connectClient({
        socket,
        backend: options.backend,
        identity: options.identity,
        psk: options.psk,
        onControl: options.onControl,
        onClose: (reason) => {
          if (winner === undefined || winner !== live) return;
          if (session === opened) session = undefined;
          if (established === live) established = undefined;
          options.onSessionClosed?.(reason);
        },
      });
      if (winner !== undefined) {
        live.close("another address answered first");
        throw new Error("another address answered first");
      }
      if (live.isClosed) throw new Error("session closed");
      winner = live;
      if (session === opened) established = live;
      for (const [other, loser] of sockets) if (other !== url) loser.close();
      return live;
    };
    const connectFirst = async (url: string): Promise<MuxSession> => {
      const saved = connect(url);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const slow = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RELOCATE_AFTER_MS);
      });
      const elsewhere = Promise.race([saved.catch(() => undefined), slow]).then(async () => {
        clearTimeout(timer);
        if (winner !== undefined) return winner;
        const found = (await options.relocate?.(url).catch(() => undefined)) ?? [];
        if (winner !== undefined) return winner;
        const others = [...new Set(found)].filter((other) => other !== url);
        return firstSuccess(
          others.map(async (other) => {
            const live = await connect(other);
            options.onRelocated?.(other);
            return live;
          }),
        );
      });
      // When nothing answers, the saved address's own failure is the one worth reporting.
      return firstSuccess([saved, elsewhere]).catch(() => saved);
    };
    const opened = Promise.resolve(
      typeof options.url === "string" ? options.url : options.url(),
    ).then(connectFirst);
    opened.catch(() => {
      if (session === opened) session = undefined;
    });
    session = opened;
    return opened;
  };

  const reset = (reason: string) => {
    const dropped = session;
    session = undefined;
    established = undefined;
    void dropped?.then((live) => live.close(reason)).catch(() => undefined);
  };

  return {
    attach: (socket) => {
      socket.pause();
      Promise.resolve(checking)
        .then(current)
        .then((live) => {
          if (socket.destroyed) return;
          bridgeSocket(live.openStream(), socket);
          socket.resume();
        })
        .catch(() => socket.destroy());
    },
    check: () => {
      // A connect cut off half way has nothing to keep; its handshake would only time out later.
      if (established === undefined) return reset("paused while connecting");
      const check: Promise<unknown> = established.check().finally(() => {
        if (checking === check) checking = undefined;
      });
      checking = check;
    },
    reset,
    isOpen: () => established !== undefined,
  };
}
