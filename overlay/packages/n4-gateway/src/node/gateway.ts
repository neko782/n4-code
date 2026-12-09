// @effect-diagnostics nodeBuiltinImport:off - Node adapter: the public listener and loopback upstream.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { MAX_MESSAGE_LEN, type KeyPair, type RandomBytes } from "@t3tools/n4-noise";
import { WebSocketServer } from "ws";

import { acceptClient, acceptPairing, type AuthorizedPeer } from "../handshake.ts";
import type { CarrierSocket, MuxSession } from "../mux.ts";
import { PAIRING_PATH_PREFIX } from "../pairing.ts";
import { bridgeSocket } from "../proxyCore.ts";

const MAX_PENDING_HANDSHAKES = 64;

export interface GatewayOptions {
  readonly host: string;
  readonly port: number;
  /** The unchanged server's loopback listener. */
  readonly upstreamPort: number;
  readonly upstreamHost?: string | undefined;
  readonly staticKeyPair: KeyPair;
  readonly authorize: (
    remoteStaticKey: Uint8Array,
  ) => AuthorizedPeer | undefined | Promise<AuthorizedPeer | undefined>;
  /** The pending pairing a lookup id names; undefined drops the connection. */
  readonly pairing?: ((lookupId: string) => PendingPairing | undefined) | undefined;
  readonly random?: RandomBytes | undefined;
}

export interface PendingPairing {
  readonly psk: Uint8Array;
  readonly handle: (request: Uint8Array) => Promise<Uint8Array | undefined>;
}

export interface RunningGateway {
  readonly port: number;
  readonly publicKey: Uint8Array;
  /** Closes every live session whose device key matches. */
  readonly closeSessions: (match: (remoteStaticKey: Uint8Array) => boolean) => number;
  /** Device keys with a live session. */
  readonly connectedKeys: () => ReadonlyArray<Uint8Array>;
  readonly close: () => Promise<void>;
}

export async function startGateway(options: GatewayOptions): Promise<RunningGateway> {
  const sessions = new Set<MuxSession>();
  let pending = 0;
  const upstreamHost = options.upstreamHost ?? "127.0.0.1";

  // Plain HTTP gets no reply at all; only a WebSocket upgrade reaches the handshake.
  const server = NodeHttp.createServer((request) => request.socket.destroy());
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_MESSAGE_LEN,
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
          psk: pairing.psk,
          handle: pairing.handle,
          random: options.random,
        }).finally(() => {
          pending--;
        });
        return;
      }
      acceptClient({
        socket: ws as unknown as CarrierSocket,
        staticKeyPair: options.staticKeyPair,
        authorize: options.authorize,
        random: options.random,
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
    publicKey: options.staticKeyPair.publicKey,
    closeSessions: (match) => {
      let closed = 0;
      for (const session of sessions) {
        if (session.remoteStaticKey && match(session.remoteStaticKey)) {
          session.close("revoked");
          closed++;
        }
      }
      return closed;
    },
    connectedKeys: () =>
      [...sessions].flatMap((session) =>
        session.remoteStaticKey ? [session.remoteStaticKey] : [],
      ),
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
