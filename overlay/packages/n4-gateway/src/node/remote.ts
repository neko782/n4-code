import { defaultNodeBackend } from "@t3tools/n4-tls/node";
import { randomBytes } from "@noble/hashes/utils.js";
import { WebSocket } from "ws";

import type { DiscoverySecret } from "../discovery.ts";
import type { CarrierSocket } from "../mux.ts";
import {
  gatewayUrlFromAddress,
  listenForRemote,
  pairRemoteWith,
  type ProxyListenOptions,
  remoteSessionOptions,
  type PairRemoteWithOptions,
  type SavedRemote,
} from "../remote.ts";
import { startClientProxy, type RunningClientProxy } from "./clientProxy.ts";
import { discoverOnLan } from "./discovery.ts";

const createSocket = (url: string) =>
  new WebSocket(url, { perMessageDeflate: false }) as unknown as CarrierSocket;

/** LAN discovery, then whatever else the caller can ask (n4-meet). */
const locateWith =
  (
    discoveryPort: number | undefined,
    extra?: (subject: DiscoverySecret) => Promise<ReadonlyArray<string>>,
  ) =>
  async (subject: DiscoverySecret): Promise<ReadonlyArray<string>> => {
    const found = await discoverOnLan(subject, { port: discoveryPort });
    const lan = found ? [gatewayUrlFromAddress(`${found.host}:${found.port}`)] : [];
    return lan.length > 0 || !extra ? lan : extra(subject);
  };

export interface PairRemoteOptions {
  readonly code: string;
  /** Where the server is; when omitted it is looked up on the LAN, then through `lookup`. */
  readonly address?: string | undefined;
  readonly name: string;
  readonly discoveryPort?: number | undefined;
  readonly lookup?: ((subject: DiscoverySecret) => Promise<ReadonlyArray<string>>) | undefined;
  readonly onConfirmationCode?: ((code: string) => void) | undefined;
  readonly save?: PairRemoteWithOptions["save"];
  readonly discard?: PairRemoteWithOptions["discard"];
}

export function pairRemote(options: PairRemoteOptions) {
  return pairRemoteWith({
    ...options,
    backend: defaultNodeBackend(),
    randomBytes,
    createSocket,
    locate: locateWith(options.discoveryPort, options.lookup),
  });
}

export interface RemoteProxyOptions extends ProxyListenOptions {
  readonly remote: SavedRemote;
  readonly onMoved?: ((gatewayUrl: string) => void) | undefined;
  readonly onDirectoryKey?: ((directoryKey: string) => void) | undefined;
  readonly discoveryPort?: number | undefined;
  readonly lookup?: ((subject: DiscoverySecret) => Promise<ReadonlyArray<string>>) | undefined;
}

export interface RunningRemoteProxy extends RunningClientProxy {
  /** Something else held the saved port, so this proxy listens elsewhere; see `listenForRemote`. */
  readonly moved: boolean;
}

/** The loopback proxy for one saved server, on the port the app saved it under if it can. */
export async function startRemoteProxy(options: RemoteProxyOptions): Promise<RunningRemoteProxy> {
  const sessionOptions = remoteSessionOptions({
    remote: options.remote,
    backend: defaultNodeBackend(),
    createSocket,
    locate: locateWith(options.discoveryPort, options.lookup),
    onMoved: options.onMoved,
    onDirectoryKey: options.onDirectoryKey,
  });
  const { proxy, moved } = await listenForRemote(
    (port) => startClientProxy({ ...sessionOptions, port }),
    options.remote.port,
    options,
  );
  return { ...proxy, moved };
}
