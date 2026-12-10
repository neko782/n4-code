// @effect-diagnostics extendsNativeError:off globalTimers:off - Plain runtime shared with React Native, outside any Effect runtime.
import type { TlsBackend } from "@t3tools/n4-tls";

import type { DiscoverySecret } from "./discovery.ts";
import { HandshakeFailedError } from "./handshake.ts";
import type { CarrierSocket } from "./mux.ts";
import { pairDevice } from "./pairDevice.ts";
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
  readonly createSocket: (url: string) => CarrierSocket;
  readonly locate: LocateGateway;
  /** Injected in tests; default real time. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

// A server announces a code only once its tunnel is up, which can be seconds after the code is
// shown, so a lookup that finds nothing is retried for a while before asking for an address.
export const PAIR_LOCATE_WINDOW_MS = 45_000;
export const PAIR_LOCATE_INTERVAL_MS = 2_500;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function locateForPairing(
  options: PairRemoteWithOptions,
  subject: DiscoverySecret,
): Promise<ReadonlyArray<string>> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const deadline = now() + PAIR_LOCATE_WINDOW_MS;
  for (;;) {
    let found: ReadonlyArray<string> = [];
    let failure: { readonly error: unknown } | undefined;
    try {
      found = await options.locate(subject);
    } catch (error) {
      failure = { error };
    }
    if (found.length > 0) return found;
    if (now() + PAIR_LOCATE_INTERVAL_MS > deadline) {
      if (failure) throw failure.error;
      return found;
    }
    await sleep(PAIR_LOCATE_INTERVAL_MS);
  }
}

/** Finds the server a pairing code belongs to and spends the code with it. */
export async function pairRemoteWith(
  options: PairRemoteWithOptions,
): Promise<{ readonly response: PairingResponse; readonly gatewayUrl: string }> {
  const secret = decodePairingCode(options.code);
  if (!secret) throw new HandshakeFailedError("not an N4 pairing code");
  const candidates =
    options.address !== undefined && options.address.trim() !== ""
      ? [gatewayUrlFromAddress(options.address)]
      : await locateForPairing(options, { kind: "pairing", secret });
  if (candidates.length === 0) {
    throw new RemoteAddressError(
      "not-found",
      "No server with this code answered. Enter its address.",
    );
  }
  let failure: unknown;
  for (const gatewayUrl of candidates) {
    try {
      const response = await pairDevice({
        gatewayUrl,
        code: options.code,
        name: options.name,
        backend: options.backend,
        createSocket: options.createSocket,
      });
      return { response, gatewayUrl };
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

export interface RemoteSessionOptions {
  readonly remote: SavedRemote;
  readonly backend: TlsBackend;
  readonly createSocket: (url: string) => CarrierSocket;
  readonly locate: LocateGateway;
  /** The server was found at a new address; persist it. */
  readonly onMoved?: ((gatewayUrl: string) => void) | undefined;
  /** The server rotated its directory key (after revoking another device); persist it. */
  readonly onDirectoryKey?: ((directoryKey: string) => void) | undefined;
}

/**
 * Session options for one saved server. A failed connect asks where the server is now and
 * retries there, so a changed address or tunnel hostname heals itself.
 */
export function remoteSessionOptions(options: RemoteSessionOptions): ProxySessionOptions {
  let gatewayUrl = options.remote.gatewayUrl;
  let directoryKey = options.remote.directoryKey;
  return {
    url: () => gatewayUrl,
    relocate: async (failedUrl) => {
      const found = await options.locate({
        kind: "directory",
        secret: hexToBytes(directoryKey),
      });
      const moved = found.find((url) => url !== failedUrl);
      if (moved === undefined) return undefined;
      gatewayUrl = moved;
      options.onMoved?.(moved);
      return moved;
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
