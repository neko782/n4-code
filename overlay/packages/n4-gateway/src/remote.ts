// @effect-diagnostics extendsNativeError:off globalTimers:off - Plain runtime shared with React Native, outside any Effect runtime.
import type { TlsBackend } from "@t3tools/n4-tls";

import type { DiscoverySecret } from "./discovery.ts";
import { ConnectFailedError, HandshakeFailedError, type RandomBytes } from "./handshake.ts";
import type { CarrierSocket } from "./mux.ts";
import { pairDevice, PairingRefusedError } from "./pairDevice.ts";
import {
  decodePairingCode,
  hexToBytes,
  N4_GATEWAY_DEFAULT_PORT,
  parseDirectoryKeyNotice,
  type PairingResponse,
} from "./pairing.ts";
import type { ProxySessionOptions } from "./proxyCore.ts";

/** What a client keeps about a paired server; every key is hex. */
export interface SavedRemote {
  /** This device's id on that server, its TLS PSK identity. */
  readonly deviceId: string;
  readonly serverName: string;
  readonly psk: string;
  readonly directoryKey: string;
  readonly gatewayUrl: string;
  /** The loopback port the app reaches this server on; kept so saved environments stay valid. */
  readonly port: number;
  /**
   * Ports the proxy had to leave because another program held them, until the app's saved
   * environment names `port` instead. Nothing may reach these.
   */
  readonly formerPorts?: ReadonlyArray<number>;
}

export class RemoteAddressError extends Error {
  override readonly name = "RemoteAddressError";
  readonly kind: "not-found" | "bad-address";
  constructor(kind: "not-found" | "bad-address", message: string) {
    super(message);
    this.kind = kind;
  }
}

/**
 * Accepts `host`, `host:port`, or a `ws(s)://` / `http(s)://` URL. Plain `ws://` is fine off
 * loopback because only TLS records travel over it.
 */
export function gatewayUrlFromAddress(address: string): string {
  const trimmed = address.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `ws://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new RemoteAddressError("bad-address", `"${trimmed}" is not a server address.`);
  }
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new RemoteAddressError("bad-address", `"${trimmed}" is not a server address.`);
  }
  if (url.port === "" && url.protocol === "ws:") url.port = String(N4_GATEWAY_DEFAULT_PORT);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** Asks wherever this platform can (the LAN, n4-meet) for the gateway URLs a secret names. */
export type LocateGateway = (subject: DiscoverySecret) => Promise<ReadonlyArray<string>>;

export interface PairRemoteWithOptions {
  readonly code: string;
  /** Where the server is; when omitted it is located. */
  readonly address?: string | undefined;
  readonly name: string;
  readonly backend: TlsBackend;
  readonly randomBytes: RandomBytes;
  readonly createSocket: (url: string) => CarrierSocket;
  readonly locate: LocateGateway;
  /** The connection's confirmation code, to show while the server's owner decides. */
  readonly onConfirmationCode?: ((code: string) => void) | undefined;
  /** Keeps the keys; the server counts the device as paired only once this resolves. */
  readonly save?: ((paired: PairedRemote) => Promise<void>) | undefined;
  /** Undoes `save` when the server could not be told it succeeded. */
  readonly discard?: (() => Promise<void>) | undefined;
}

export interface PairedRemote {
  readonly response: PairingResponse;
  readonly gatewayUrl: string;
}

/** Finds the server a pairing code belongs to and spends the code with it. */
export async function pairRemoteWith(options: PairRemoteWithOptions): Promise<PairedRemote> {
  const secret = decodePairingCode(options.code);
  if (!secret) throw new HandshakeFailedError("not an N4 pairing code");
  const candidates =
    options.address !== undefined && options.address.trim() !== ""
      ? [gatewayUrlFromAddress(options.address)]
      : await options.locate({ kind: "pairing", secret });
  if (candidates.length === 0) {
    throw new RemoteAddressError(
      "not-found",
      "No server with this code answered. Enter its address.",
    );
  }
  let failure: unknown;
  let answered = false;
  for (const gatewayUrl of candidates) {
    try {
      const response = await pairDevice({
        gatewayUrl,
        code: options.code,
        name: options.name,
        backend: options.backend,
        randomBytes: options.randomBytes,
        createSocket: options.createSocket,
        onConfirmationCode: options.onConfirmationCode,
        save: async (paired) => {
          answered = true;
          await options.save?.({ response: paired, gatewayUrl });
        },
        discard: options.discard,
      });
      return { response, gatewayUrl };
    } catch (error) {
      // The owner answered: the code is spent, so no other address could pair.
      if (answered || error instanceof PairingRefusedError) throw error;
      failure = error;
    }
  }
  throw failure;
}

export type PairRemoteFailure =
  | RemoteAddressError["kind"]
  | PairingRefusedError["reason"]
  | "rejected"
  | "unreachable"
  | "unexpected";

/**
 * Why `pairRemoteWith` failed, for the app to explain. Anything the protocol doesn't throw itself
 * is a defect in the app: it is "unexpected" and callers log it, never a connection problem.
 */
export const pairRemoteFailure = (cause: unknown): PairRemoteFailure =>
  cause instanceof RemoteAddressError
    ? cause.kind
    : cause instanceof PairingRefusedError
      ? cause.reason
      : cause instanceof HandshakeFailedError
        ? "rejected"
        : cause instanceof ConnectFailedError
          ? "unreachable"
          : "unexpected";

export interface RemoteSessionOptions {
  readonly remote: SavedRemote;
  readonly backend: TlsBackend;
  readonly createSocket: (url: string) => CarrierSocket;
  readonly locate: LocateGateway;
  /** The server answered at a new address (its handshake succeeded there); persist it. */
  readonly onMoved?: ((gatewayUrl: string) => void) | undefined;
  /** The server rotated its directory key (after revoking another device); persist it. */
  readonly onDirectoryKey?: ((directoryKey: string) => void) | undefined;
}

/**
 * Session options for one saved server. A failed or slow connect asks where the server is now
 * and tries every address there, so a changed address or tunnel hostname heals itself once a
 * handshake there succeeds.
 */
export function remoteSessionOptions(options: RemoteSessionOptions): ProxySessionOptions {
  let gatewayUrl = options.remote.gatewayUrl;
  let directoryKey = options.remote.directoryKey;
  return {
    url: () => gatewayUrl,
    relocate: async (triedUrl) => {
      const found = await options.locate({
        kind: "directory",
        secret: hexToBytes(directoryKey),
      });
      return found.filter((url) => url !== triedUrl);
    },
    // Only an address the server proved itself at replaces the saved one: a discovery answer
    // alone could be stale or replayed.
    onRelocated: (moved) => {
      if (moved === gatewayUrl) return;
      gatewayUrl = moved;
      options.onMoved?.(moved);
    },
    createSocket: options.createSocket,
    backend: options.backend,
    identity: options.remote.deviceId,
    psk: hexToBytes(options.remote.psk),
    onControl: (message) => {
      const rotated = parseDirectoryKeyNotice(message);
      if (rotated === undefined || rotated === directoryKey) return;
      directoryKey = rotated;
      options.onDirectoryKey?.(rotated);
    },
  };
}

export interface ProxyListenOptions {
  /** Tries at the saved port before giving it up; a restarting app may still hold it briefly. */
  readonly attempts?: number | undefined;
  readonly retryDelayMs?: number | undefined;
}

/**
 * Opens a saved server's loopback proxy on its saved port, or on a fresh one when something else
 * holds that port. `moved` then says the app's saved address now reaches whatever holds the old
 * port, not this app: the caller must point the saved environment at the new port, and must not
 * let the app use the old one meanwhile.
 */
export async function listenForRemote<T extends { readonly port: number }>(
  listen: (port: number) => Promise<T>,
  savedPort: number,
  options: ProxyListenOptions = {},
): Promise<{ readonly proxy: T; readonly moved: boolean }> {
  if (savedPort === 0) return { proxy: await listen(0), moved: false };
  const attempts = Math.max(1, options.attempts ?? 4);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return { proxy: await listen(savedPort), moved: false };
    } catch {
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 250));
      }
    }
  }
  const proxy = await listen(0);
  return { proxy, moved: proxy.port !== savedPort };
}

/** A move off a taken loopback port, as two loopback origins. Same shape as `N4ProxyMove`. */
export interface ProxyMove {
  readonly from: string;
  readonly to: string;
}

export const loopbackOrigin = (port: number): string => `http://127.0.0.1:${port}`;

/** Whether an environment address on loopback `port` names this saved server, moved or not. */
export const remoteAnswersAt = (remote: SavedRemote, port: number): boolean =>
  remote.port === port || (remote.formerPorts ?? []).includes(port);

/** The moves saved environments may still need, oldest port first. */
export const pendingProxyMoves = (remotes: ReadonlyArray<SavedRemote>): ProxyMove[] =>
  remotes.flatMap((remote) =>
    (remote.formerPorts ?? []).map((port) => ({
      from: loopbackOrigin(port),
      to: loopbackOrigin(remote.port),
    })),
  );

/** `remote` after its proxy moved from its saved port to `port`. */
export function movedRemote<R extends SavedRemote>(remote: R, port: number): R {
  return {
    ...remote,
    port,
    formerPorts: [...new Set([...(remote.formerPorts ?? []), remote.port])],
  };
}

/** `remote` without the former ports `settled` moved its environment off. */
export function settleProxyMoves<R extends SavedRemote>(
  remote: R,
  settled: ReadonlyArray<ProxyMove>,
): R {
  if (remote.formerPorts === undefined) return remote;
  const done = new Set(settled.map((move) => `${move.from} ${move.to}`));
  const to = loopbackOrigin(remote.port);
  const formerPorts = remote.formerPorts.filter(
    (port) => !done.has(`${loopbackOrigin(port)} ${to}`),
  );
  if (formerPorts.length === remote.formerPorts.length) return remote;
  const { formerPorts: _dropped, ...rest } = remote;
  return (formerPorts.length === 0 ? rest : { ...rest, formerPorts }) as R;
}
