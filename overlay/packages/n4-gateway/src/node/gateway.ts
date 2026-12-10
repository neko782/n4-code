// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Node adapter: the public listener and loopback upstream.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import type { TlsBackend } from "@t3tools/n4-tls";
import { defaultNodeBackend } from "@t3tools/n4-tls/node";
import { WebSocketServer, type WebSocket } from "ws";

import {
  acceptClient,
  acceptPairing,
  type AcceptPairingOptions,
  type AuthorizedPeer,
} from "../handshake.ts";
import type { CarrierSocket, MuxSession } from "../mux.ts";
import { PAIRING_PATH_PREFIX } from "../pairing.ts";
import { MAX_CARRIER_MESSAGE } from "../protocol.ts";
import { bridgeSocket } from "../proxyCore.ts";

// Pairing and session handshakes are limited separately so a flood of one can't starve the
// other. At a limit the oldest pending handshake makes room, and a connection that sends no
// ClientHello quickly is dropped (a pairing one also when its request lags the handshake, see
// acceptPairing), so idle sockets can't lock devices out.
const MAX_PENDING_SESSIONS = 64;
const MAX_PENDING_PAIRINGS = 8;
const FIRST_MESSAGE_MS = 3_000;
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
  /** Tests only: how long a new connection may wait before its ClientHello. */
  readonly firstMessageMs?: number | undefined;
}

export interface PendingPairing {
  readonly identity: string;
  readonly psk: Uint8Array;
  readonly claim: AcceptPairingOptions["claim"];
  readonly handle: AcceptPairingOptions["handle"];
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
  const pendingSessions = new Set<WebSocket>();
  const pendingPairings = new Set<WebSocket>();
  const upstreamHost = options.upstreamHost ?? "127.0.0.1";
  const backend = options.backend ?? defaultNodeBackend();

  // Plain HTTP gets no reply at all; only a WebSocket upgrade reaches the handshake.
  const server = NodeHttp.createServer((request) => request.socket.destroy());
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_CARRIER_MESSAGE,
  });

  const track = (pool: Set<WebSocket>, limit: number, ws: WebSocket) => {
    if (pool.size >= limit) {
      const oldest = pool.values().next().value;
      if (oldest) {
        pool.delete(oldest);
        oldest.terminate();
      }
    }
    pool.add(ws);
    const deadline = setTimeout(() => ws.terminate(), options.firstMessageMs ?? FIRST_MESSAGE_MS);
    ws.once("message", () => clearTimeout(deadline));
    ws.once("close", () => clearTimeout(deadline));
    return () => pool.delete(ws);
  };

  server.on("upgrade", (request, socket, head) => {
    const path = request.url ?? "/";
    const pairing = path.startsWith(PAIRING_PATH_PREFIX)
      ? options.pairing?.(path.slice(PAIRING_PATH_PREFIX.length))
      : undefined;
    wss.handleUpgrade(request, socket, head, (ws) => {
      if (path.startsWith(PAIRING_PATH_PREFIX) && !pairing) {
        // Dropped only once open, so the device can tell a dead code from an unreachable server.
        ws.terminate();
        return;
      }
      if (pairing) {
        const done = track(pendingPairings, MAX_PENDING_PAIRINGS, ws);
        void acceptPairing({
          socket: ws as unknown as CarrierSocket,
          backend,
          identity: pairing.identity,
          psk: pairing.psk,
          claim: pairing.claim,
          handle: pairing.handle,
        })
          // acceptPairing settles every failure itself; this keeps a slip from exiting Node.
          .catch(() => ws.terminate())
          .finally(done);
        return;
      }
      const done = track(pendingSessions, MAX_PENDING_SESSIONS, ws);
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
        .finally(done);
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
