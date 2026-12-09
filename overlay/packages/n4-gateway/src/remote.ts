// @effect-diagnostics extendsNativeError:off - Plain runtime shared with React Native, outside any Effect runtime.
import { keyPairFromSecret, type KeyPair, type RandomBytes } from "@t3tools/n4-noise";

import type { DiscoverySecret } from "./discovery.ts";
import { HandshakeFailedError } from "./handshake.ts";
import type { CarrierSocket } from "./mux.ts";
import { pairDevice } from "./pairDevice.ts";
import {
  decodePairingCode,
  hexToBytes,
  N4_GATEWAY_DEFAULT_PORT,
  type PairingResponse,
} from "./pairing.ts";
import type { ProxySessionOptions } from "./proxyCore.ts";

/** What a client keeps about a paired server; every key is hex. */
export interface SavedRemote {
  readonly deviceId: string;
  readonly serverName: string;
  readonly serverPublicKey: string;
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
 * loopback because only Noise frames travel over it.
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
  readonly staticKeyPair: KeyPair;
  readonly createSocket: (url: string) => CarrierSocket;
  readonly locate: LocateGateway;
  readonly random?: RandomBytes | undefined;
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
      : await options.locate({ kind: "pairing", secret });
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
        staticKeyPair: options.staticKeyPair,
        createSocket: options.createSocket,
        random: options.random,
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
  readonly identitySecret: Uint8Array;
  readonly createSocket: (url: string) => CarrierSocket;
  readonly locate: LocateGateway;
  /** The server was found at a new address; persist it. */
  readonly onMoved?: ((gatewayUrl: string) => void) | undefined;
  readonly random?: RandomBytes | undefined;
}

/**
 * Session options for one saved server. After a failed connect, the next session first asks
 * where the server is now, so a changed address or tunnel hostname heals itself.
 */
export function remoteSessionOptions(options: RemoteSessionOptions): ProxySessionOptions {
  let gatewayUrl = options.remote.gatewayUrl;
  let stale = false;
  return {
    url: async () => {
      if (!stale) return gatewayUrl;
      stale = false;
      const found = await options
        .locate({ kind: "directory", secret: hexToBytes(options.remote.directoryKey) })
        .catch(() => []);
      const moved = found.find((url) => url !== gatewayUrl) ?? found[0];
      if (moved && moved !== gatewayUrl) {
        gatewayUrl = moved;
        options.onMoved?.(moved);
      }
      return gatewayUrl;
    },
    onConnectFailed: () => {
      stale = true;
    },
    createSocket: options.createSocket,
    serverStaticKey: hexToBytes(options.remote.serverPublicKey),
    staticKeyPair: keyPairFromSecret(options.identitySecret),
    psk: hexToBytes(options.remote.psk),
    random: options.random,
  };
}
