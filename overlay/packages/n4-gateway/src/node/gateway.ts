// @effect-diagnostics nodeBuiltinImport:off - Node adapter: the public listener and loopback upstream.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import type { TlsBackend } from "@t3tools/n4-tls";
import { defaultNodeBackend } from "@t3tools/n4-tls/node";
import { WebSocketServer } from "ws";

import { acceptClient, acceptPairing, type AuthorizedPeer } from "../handshake.ts";
import type { CarrierSocket, MuxSession } from "../mux.ts";
import { PAIRING_PATH_PREFIX } from "../pairing.ts";
import { MAX_CARRIER_MESSAGE } from "../protocol.ts";
import { bridgeSocket } from "../proxyCore.ts";

const MAX_PENDING_HANDSHAKES = 64;
// One WebSocket message carries whatever ciphertext one TLS write produced: at most a 64 KiB
// frame plus record overhead. Anything far larger is not ours.

export interface GatewayOptions {
  readonly host: string;
  readonly port: number;
  /** The unchanged server's loopback listener. */
  readonly upstreamPort: number;
  readonly upstreamHost?: string | undefined;
  /** Defaults to node:tls, or the addon inside Electron. */
  readonly backend?: TlsBackend | undefined;
  /** The paired device a PSK identity names; undefined refuses it. Must answer synchronously. */
  readonly authorize: (identity: string) => AuthorizedPeer | undefined;
  /** The pending pairing a lookup id names; undefined drops the connection. */
  readonly pairing?: ((lookupId: string) => PendingPairing | undefined) | undefined;
}

export interface PendingPairing {
  readonly identity: string;
  readonly psk: Uint8Array;
  readonly handle: (request: Uint8Array) => Promise<Uint8Array | undefined>;
}

export interface RunningGateway {
  readonly port: number;
  /** Closes every live session whose device id matches. */
  readonly closeSessions: (match: (deviceId: string) => boolean) => number;
  /** Sends a notice to every live session. */
  readonly broadcast: (message: unknown) => void;
  /** Device ids with a live session. */
  readonly connectedDevices: () => ReadonlyArray<string>;
  readonly close: () => Promise<void>;
}

export async function startGateway(options: GatewayOptions): Promise<RunningGateway> {
  const sessions = new Set<MuxSession>();
  let pending = 0;
  const upstreamHost = options.upstreamHost ?? "127.0.0.1";
  const backend = options.backend ?? defaultNodeBackend();

  // Plain HTTP gets no reply at all; only a WebSocket upgrade reaches the handshake.
  const server = NodeHttp.createServer((request) => request.socket.destroy());
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_CARRIER_MESSAGE,
  });

  server.on("upgrade", (request, socket, head) => {
    if (pending >= MAX_PENDING_HANDSHAKES) {
      socket.destroy();
      return;
    }
    const path = request.url ?? "/";
    const pairing = path.startsWith(PAIRING_PATH_PREFIX)
      ? options.pairing?.(path.slice(PAIRING_PATH_PREFIX.length))
      : undefined;
    if (path.startsWith(PAIRING_PATH_PREFIX) && !pairing) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      pending++;
      if (pairing) {
        void acceptPairing({
          socket: ws as unknown as CarrierSocket,
          backend,
          identity: pairing.identity,
          psk: pairing.psk,
          handle: pairing.handle,
        }).finally(() => {
          pending--;
        });
        return;
      }
      acceptClient({
        socket: ws as unknown as CarrierSocket,
        backend,
        authorize: options.authorize,
        onStream: (stream) => {
          const upstream = NodeNet.connect({
            host: upstreamHost,
            port: options.upstreamPort,
            allowHalfOpen: true,
          });
          upstream.setNoDelay(true);
          bridgeSocket(stream, upstream);
        },
      })
        .then((session) => {
          if (!session) return;
          sessions.add(session);
          ws.once("close", () => sessions.delete(session));
        })
        .finally(() => {
          pending--;
        });
    });
  });
  server.on("clientError", (_error, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;

  return {
    port,
    closeSessions: (match) => {
      let closed = 0;
      for (const session of sessions) {
        if (session.identity !== undefined && match(session.identity)) {
          session.close("revoked");
          closed++;
        }
      }
      return closed;
    },
    broadcast: (message) => {
      for (const session of sessions) session.sendControl(message);
    },
    connectedDevices: () =>
      [...sessions].flatMap((session) => (session.identity ? [session.identity] : [])),
    close: () =>
      new Promise((resolve) => {
        for (const session of sessions) session.close("gateway stopped");
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
