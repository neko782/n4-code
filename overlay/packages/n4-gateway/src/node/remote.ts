// @effect-diagnostics extendsNativeError:off - Plain Node adapter, outside any Effect runtime.
import { keyPairFromSecret, type KeyPair } from "@t3tools/n4-noise";
import { WebSocket } from "ws";

import { HandshakeFailedError } from "../handshake.ts";
import type { CarrierSocket } from "../mux.ts";
import { pairDevice } from "../pairDevice.ts";
import {
  decodePairingCode,
  hexToBytes,
  N4_GATEWAY_DEFAULT_PORT,
  type PairingResponse,
} from "../pairing.ts";
import { startClientProxy, type RunningClientProxy } from "./clientProxy.ts";
import { discoverOnLan } from "./discovery.ts";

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

const createSocket = (url: string) =>
  new WebSocket(url, { perMessageDeflate: false }) as unknown as CarrierSocket;

export interface PairRemoteOptions {
  readonly code: string;
  /** Where the server is; when omitted it is looked up on the LAN. */
  readonly address?: string | undefined;
  readonly name: string;
  readonly staticKeyPair: KeyPair;
  readonly discoveryPort?: number | undefined;
}

/** Finds the server a pairing code belongs to and spends the code with it. */
export async function pairRemote(
  options: PairRemoteOptions,
): Promise<{ readonly response: PairingResponse; readonly gatewayUrl: string }> {
  const secret = decodePairingCode(options.code);
  if (!secret) throw new HandshakeFailedError("not an N4 pairing code");
  let gatewayUrl: string;
  if (options.address !== undefined && options.address.trim() !== "") {
    gatewayUrl = gatewayUrlFromAddress(options.address);
  } else {
    const found = await discoverOnLan({ kind: "pairing", secret }, { port: options.discoveryPort });
    if (!found) {
      throw new RemoteAddressError(
        "not-found",
        "No server with this code answered on the local network. Enter its address.",
      );
    }
    gatewayUrl = gatewayUrlFromAddress(`${found.host}:${found.port}`);
  }
  const response = await pairDevice({
    gatewayUrl,
    code: options.code,
    name: options.name,
    staticKeyPair: options.staticKeyPair,
    createSocket,
  });
  return { response, gatewayUrl };
}

export interface RemoteProxyOptions {
  readonly remote: SavedRemote;
  readonly identitySecret: Uint8Array;
  /** The server answered on the LAN at a new address; persist it. */
  readonly onMoved?: ((gatewayUrl: string) => void) | undefined;
  readonly discoveryPort?: number | undefined;
}

/**
 * The loopback proxy for one saved server. After a failed connect, the next session first asks
 * the LAN where the server is now, so a changed DHCP address heals itself.
 */
export function startRemoteProxy(options: RemoteProxyOptions): Promise<RunningClientProxy> {
  let gatewayUrl = options.remote.gatewayUrl;
  let stale = false;
  return startClientProxy({
    url: async () => {
      if (!stale) return gatewayUrl;
      stale = false;
      const found = await discoverOnLan(
        { kind: "directory", secret: hexToBytes(options.remote.directoryKey) },
        { port: options.discoveryPort },
      );
      const moved = found && gatewayUrlFromAddress(`${found.host}:${found.port}`);
      if (moved && moved !== gatewayUrl) {
        gatewayUrl = moved;
        options.onMoved?.(moved);
      }
      return gatewayUrl;
    },
    onConnectFailed: () => {
      stale = true;
    },
    serverStaticKey: hexToBytes(options.remote.serverPublicKey),
    staticKeyPair: keyPairFromSecret(options.identitySecret),
    psk: hexToBytes(options.remote.psk),
    port: options.remote.port,
  });
}
