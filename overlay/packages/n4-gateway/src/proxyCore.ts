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
  /** After a failed connect: where the gateway is now, or undefined to give up. */
  readonly relocate?: ((failedUrl: string) => Promise<string | undefined>) | undefined;
  /** The session opened at the address `relocate` gave: persist it only now. */
  readonly onRelocated?: ((url: string) => void) | undefined;
}

export interface ProxySessions {
  /** Bridges a freshly accepted loopback socket into the shared session, opening it if needed. */
  readonly attach: (socket: ProxiedSocket) => void;
  /** Drops the current session so the next connection opens a new one, as after an app resume. */
  readonly reset: (reason: string) => void;
}

/**
 * One TLS session shared by every loopback connection. It opens on first use and again after
 * it drops, so the app's own reconnects drive recovery.
 */
export function createProxySessions(options: ProxySessionOptions): ProxySessions {
  let session: Promise<MuxSession> | undefined;

  const current = (): Promise<MuxSession> => {
    if (session) return session;
    const connect = (url: string) =>
      connectClient({
        socket: options.createSocket(url),
        backend: options.backend,
        identity: options.identity,
        psk: options.psk,
        onControl: options.onControl,
        onClose: (reason) => {
          if (session === opened) session = undefined;
          options.onSessionClosed?.(reason);
        },
      });
    const opened = Promise.resolve(
      typeof options.url === "string" ? options.url : options.url(),
    ).then((url) =>
      connect(url).catch(async (error: unknown) => {
        const moved = await options.relocate?.(url).catch(() => undefined);
        if (moved === undefined || moved === url) throw error;
        const live = await connect(moved);
        options.onRelocated?.(moved);
        return live;
      }),
    );
    opened.catch(() => {
      if (session === opened) session = undefined;
    });
    session = opened;
    return opened;
  };

  return {
    attach: (socket) => {
      socket.pause();
      current()
        .then((live) => {
          if (socket.destroyed) return;
          bridgeSocket(live.openStream(), socket);
          socket.resume();
        })
        .catch(() => socket.destroy());
    },
    reset: (reason) => {
      const dropped = session;
      session = undefined;
      void dropped?.then((live) => live.close(reason)).catch(() => undefined);
    },
  };
}
