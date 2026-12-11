// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Node adapter: the public listener and loopback upstream.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import type { TlsBackend } from "@t3tools/n4-tls";
import { defaultNodeBackend } from "@t3tools/n4-tls/node";
import { WebSocket, WebSocketServer } from "ws";

import {
  acceptClient,
  acceptPairing,
  type AcceptPairingOptions,
  type AuthorizedPeer,
} from "../handshake.ts";
import type { CarrierSocket, MuxSession } from "../mux.ts";
import { PAIRING_PATH_PREFIX } from "../pairing.ts";
import { MAX_CARRIER_MESSAGE } from "../protocol.ts";
import { bridgeSocket, type CarrierPressure } from "../proxyCore.ts";

// Pairing and session handshakes are limited separately so a flood of one can't starve the
// other. At a limit the oldest pending handshake makes room, and one with no quick ClientHello
// is dropped, so idle sockets can't lock devices out. A connection leaves its pool once its
// handshake finishes, so a flood only evicts others that haven't proved a key either.
const MAX_PENDING_SESSIONS = 64;
const MAX_PENDING_PAIRINGS = 8;
const FIRST_MESSAGE_MS = 3_000;
// Mux windows bound each stream, but a device that grants credit and stops reading still fills
// the carrier's send buffer; past the high mark upstream reads pause until it drains to the low.
const CARRIER_HIGH_WATER = 4 * 1024 * 1024;
const CARRIER_LOW_WATER = 1024 * 1024;
const CARRIER_POLL_MS = 5;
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

/** `ws` has no drain event, so a backed-up carrier is polled until it drains. */
function carrierPressure(ws: WebSocket): CarrierPressure {
  const waiting = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = () => {
    timer = undefined;
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > CARRIER_LOW_WATER) {
      timer = setTimeout(poll, CARRIER_POLL_MS);
      return;
    }
    const ready = [...waiting];
    waiting.clear();
    for (const resume of ready) resume();
  };
  return {
    full: (resume) => {
      if (ws.bufferedAmount <= CARRIER_HIGH_WATER) return false;
      waiting.add(resume);
      timer ??= setTimeout(poll, CARRIER_POLL_MS);
      return true;
    },
  };
}

export async function startGateway(options: GatewayOptions): Promise<RunningGateway> {
  const sessions = new Set<MuxSession>();
  const pendingSessions = new Set<WebSocket>();
  const pendingPairings = new Set<WebSocket>();
  // Session handshakes in flight, by the identity they presented, so a revoke reaches them too.
  const handshaking = new Map<WebSocket, string>();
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
          // The owner may take a minute to decide; a flood must not evict a proven device.
          onSecured: done,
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
      const carrier = carrierPressure(ws);
      acceptClient({
        socket: ws as unknown as CarrierSocket,
        backend,
        authorize: options.authorize,
        onIdentity: (identity) => handshaking.set(ws, identity),
        onStream: (stream) => {
          const upstream = NodeNet.connect({
            host: upstreamHost,
            port: options.upstreamPort,
            allowHalfOpen: true,
          });
          upstream.setNoDelay(true);
          bridgeSocket(stream, upstream, carrier);
        },
      })
        .then((session) => {
          if (!session) return;
          // closeSessions may have dropped the socket between the handshake and here.
          if (ws.readyState !== WebSocket.OPEN) {
            session.close("revoked");
            return;
          }
          sessions.add(session);
          ws.once("close", () => sessions.delete(session));
        })
        .finally(() => {
          handshaking.delete(ws);
          done();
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
      for (const [ws, identity] of handshaking) {
        if (match(identity)) {
          handshaking.delete(ws);
          ws.terminate();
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
