// @effect-diagnostics nodeBuiltinImport:off - Node adapter: the loopback listener the app talks to.
import * as NodeNet from "node:net";

import { MAX_MESSAGE_LEN, type KeyPair, type RandomBytes } from "@t3tools/n4-noise";
import { WebSocket } from "ws";

import { connectClient } from "../handshake.ts";
import type { CarrierSocket, MuxSession } from "../mux.ts";
import { bridgeSocket } from "./bridge.ts";

export interface ClientProxyOptions {
  /** The gateway's WebSocket URL (`ws://` on a LAN, `wss://` through a tunnel). */
  readonly url: string;
  readonly serverStaticKey: Uint8Array;
  readonly staticKeyPair: KeyPair;
  readonly psk: Uint8Array;
  /** Loopback port to listen on; 0 picks one. */
  readonly port?: number | undefined;
  readonly random?: RandomBytes | undefined;
  readonly onSessionClosed?: ((reason: string) => void) | undefined;
}

export interface RunningClientProxy {
  readonly port: number;
  /** What the app uses as the server's address. */
  readonly origin: string;
  readonly close: () => Promise<void>;
}

/**
 * A loopback listener whose every TCP connection becomes one stream in a shared Noise session.
 * The session is opened on first use and again after it drops, so the app's own reconnects
 * drive recovery.
 */
export async function startClientProxy(options: ClientProxyOptions): Promise<RunningClientProxy> {
  let session: Promise<MuxSession> | undefined;
  let closed = false;
  const sockets = new Set<NodeNet.Socket>();

  const currentSession = (): Promise<MuxSession> => {
    if (session) return session;
    const ws = new WebSocket(options.url, {
      perMessageDeflate: false,
      maxPayload: MAX_MESSAGE_LEN,
    });
    const opened = connectClient({
      socket: ws as unknown as CarrierSocket,
      serverStaticKey: options.serverStaticKey,
      staticKeyPair: options.staticKeyPair,
      psk: options.psk,
      random: options.random,
      onClose: (reason) => {
        if (session === opened) session = undefined;
        options.onSessionClosed?.(reason);
      },
    });
    opened.catch(() => {
      if (session === opened) session = undefined;
    });
    session = opened;
    return opened;
  };

  const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
    if (closed) return socket.destroy();
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setNoDelay(true);
    socket.pause();
    currentSession()
      .then((live) => {
        if (socket.destroyed) return;
        bridgeSocket(live.openStream(), socket);
        socket.resume();
      })
      .catch(() => socket.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: async () => {
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const live = await session?.catch(() => undefined);
      live?.close("proxy stopped");
    },
  };
}
