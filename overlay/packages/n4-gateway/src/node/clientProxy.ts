// @effect-diagnostics nodeBuiltinImport:off - Node adapter: the loopback listener the app talks to.
import * as NodeNet from "node:net";

import { WebSocket } from "ws";

import type { CarrierSocket } from "../mux.ts";
import { defaultNodeBackend } from "@t3tools/n4-tls/node";

import { MAX_CARRIER_MESSAGE } from "../protocol.ts";
import { createProxySessions, type ProxySessionOptions } from "../proxyCore.ts";

export interface ClientProxyOptions extends Omit<ProxySessionOptions, "createSocket" | "backend"> {
  /** Defaults to node:tls, or the addon inside Electron. */
  readonly backend?: ProxySessionOptions["backend"] | undefined;
  /** Loopback port to listen on; 0 picks one. */
  readonly port?: number | undefined;
}

export interface RunningClientProxy {
  readonly port: number;
  /** What the app uses as the server's address. */
  readonly origin: string;
  readonly close: () => Promise<void>;
}

/** A loopback listener whose every TCP connection becomes one stream in a shared TLS session. */
export async function startClientProxy(options: ClientProxyOptions): Promise<RunningClientProxy> {
  let closed = false;
  const sockets = new Set<NodeNet.Socket>();
  const sessions = createProxySessions({
    ...options,
    backend: options.backend ?? defaultNodeBackend(),
    createSocket: (url) =>
      new WebSocket(url, {
        perMessageDeflate: false,
        maxPayload: MAX_CARRIER_MESSAGE,
      }) as unknown as CarrierSocket,
  });

  const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
    if (closed) return socket.destroy();
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setNoDelay(true);
    sessions.attach(socket);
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
      sessions.reset("proxy stopped");
    },
  };
}
