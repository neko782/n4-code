// @effect-diagnostics globalConsole:off - Browser runtime, outside any Effect runtime.
import { randomBytes } from "@noble/hashes/utils.js";
import type { TlsBackend } from "@t3tools/n4-tls";

import type { N4DesktopBridge } from "../desktop.ts";
import type { CarrierSocket } from "../mux.ts";
import { decodePairingCode, deviceFingerprint, hexToBytes } from "../pairing.ts";
import { createProxySessions, type ProxySessions } from "../proxyCore.ts";
import {
  type LocateGateway,
  pairRemoteFailure,
  pairRemoteWith,
  remoteSessionOptions,
  type SavedRemote,
} from "../remote.ts";
import { fetchOverDuplex } from "./http.ts";
import { type ByteDuplex, memorySocket } from "./memorySocket.ts";
import { TunnelWebSocket } from "./webSocket.ts";

/** Reserved by RFC 2606: a request that ever escaped the tunnel could not resolve. */
const HOST_SUFFIX = ".n4.invalid";
// Below the session's stream limit, so a page full of images can't starve the app's sockets.
const MAX_REQUESTS = 48;

/**
 * The address the app saves for a paired server. A browser can't listen on loopback, so this
 * names no real host: `fetch` and `WebSocket` for it go through the server's TLS channel.
 */
export const webRemoteOrigin = (deviceId: string): string => `https://${deviceId}${HOST_SUFFIX}`;

/** The device id in a `webRemoteOrigin` URL; undefined for any other URL. */
export function webRemoteDeviceId(url: string): string | undefined {
  const host = URL.canParse(url) ? new URL(url).hostname : "";
  return host.endsWith(HOST_SUFFIX) ? host.slice(0, -HOST_SUFFIX.length) : undefined;
}

/** A secure page may only open `wss:`, except to this machine; nothing else is worth trying. */
export function reachableFromPage(gatewayUrl: string, securePage: boolean): boolean {
  if (!URL.canParse(gatewayUrl)) return false;
  const { protocol, hostname } = new URL(gatewayUrl);
  if (protocol === "wss:" || !securePage) return true;
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/** Where this browser keeps its servers and their keys. */
export interface RemoteStore {
  readonly all: () => Promise<ReadonlyArray<SavedRemote>>;
  readonly get: (deviceId: string) => Promise<SavedRemote | undefined>;
  readonly put: (remote: SavedRemote) => Promise<void>;
  readonly delete: (deviceId: string) => Promise<void>;
}

export interface WebRemotesOptions {
  readonly store: RemoteStore;
  readonly loadBackend: () => Promise<TlsBackend>;
  readonly createSocket: (url: string) => CarrierSocket;
  /** The n4-meet directory; a browser can't search the LAN. */
  readonly locate: LocateGateway | undefined;
  readonly securePage: boolean;
  readonly deviceName: string;
}

export interface WebRemotes {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly webSocket: (url: string | URL, protocols?: string | string[]) => TunnelWebSocket;
  /** Drops sessions that died while the page was asleep or offline. */
  readonly check: () => void;
  readonly bridge: N4DesktopBridge;
}

/** Paired servers in a browser: what the desktop's main process and its loopback proxies do. */
export function createWebRemotes(options: WebRemotesOptions): WebRemotes {
  const { store } = options;
  const sessions = new Map<string, Promise<ProxySessions>>();
  let backend: Promise<TlsBackend> | undefined;
  const loadBackend = () => {
    backend ??= options.loadBackend().catch((cause: unknown) => {
      backend = undefined;
      throw cause;
    });
    return backend;
  };

  const locate: LocateGateway = async (subject) =>
    ((await options.locate?.(subject)) ?? []).filter((url) =>
      reachableFromPage(url, options.securePage),
    );

  const remember = async (deviceId: string, change: Partial<SavedRemote>) => {
    const saved = await store.get(deviceId);
    if (saved) await store.put({ ...saved, ...change });
  };
  const persist = (deviceId: string, change: Partial<SavedRemote>) => {
    remember(deviceId, change).catch((cause: unknown) =>
      console.error("[n4] could not save a server's new address or key", cause),
    );
  };

  const sessionsFor = (deviceId: string): Promise<ProxySessions> => {
    const current = sessions.get(deviceId);
    if (current) return current;
    const created = (async () => {
      const [remote, tls] = await Promise.all([store.get(deviceId), loadBackend()]);
      if (!remote) throw new TypeError("this browser is not paired with that server");
      return createProxySessions(
        remoteSessionOptions({
          remote,
          backend: tls,
          createSocket: options.createSocket,
          locate,
          onMoved: (gatewayUrl) => persist(deviceId, { gatewayUrl }),
          onDirectoryKey: (directoryKey) => persist(deviceId, { directoryKey }),
        }),
      );
    })();
    sessions.set(deviceId, created);
    created.catch(() => {
      if (sessions.get(deviceId) === created) sessions.delete(deviceId);
    });
    return created;
  };

  const open = (deviceId: string): ByteDuplex => {
    const { socket, duplex } = memorySocket();
    sessionsFor(deviceId).then(
      (live) => live.attach(socket),
      (cause: unknown) => {
        console.warn("[n4] could not open a connection", cause);
        socket.destroy();
      },
    );
    return duplex;
  };
  const deviceIdOf = (url: string): string => {
    const deviceId = webRemoteDeviceId(url);
    if (deviceId === undefined) throw new TypeError("not a paired server's address");
    return deviceId;
  };

  let running = 0;
  const waiting: Array<() => void> = [];
  /** Holds a request slot until the response's head is in. */
  const limited = async <T>(run: () => Promise<T>): Promise<T> => {
    if (running >= MAX_REQUESTS) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      return await run();
    } finally {
      running--;
      waiting.shift()?.();
    }
  };

  const forget = async (deviceId: string) => {
    const live = sessions.get(deviceId);
    sessions.delete(deviceId);
    await store.delete(deviceId);
    live?.then((session) => session.reset("server forgotten")).catch(() => undefined);
  };

  const bridge: N4DesktopBridge = {
    pairServer: async ({ code, address }, onConfirmationCode) => {
      if (decodePairingCode(code) === undefined) return { type: "failed", reason: "invalid-code" };
      let saved: string | undefined;
      try {
        const { response } = await pairRemoteWith({
          code,
          address,
          name: options.deviceName,
          backend: await loadBackend(),
          randomBytes,
          createSocket: options.createSocket,
          locate,
          onConfirmationCode,
          // Saved before the device confirms, so the server never counts one that kept nothing.
          save: async (paired) => {
            const { deviceId, serverName, psk, directoryKey } = paired.response;
            await store.put({
              deviceId,
              serverName,
              psk,
              directoryKey,
              gatewayUrl: paired.gatewayUrl,
              port: 0,
            });
            saved = deviceId;
          },
          discard: async () => {
            if (saved !== undefined) await forget(saved);
          },
        });
        // A server hands every device the same directory key, so it names the server re-paired.
        for (const remote of await store.all()) {
          if (
            remote.directoryKey === response.directoryKey &&
            remote.deviceId !== response.deviceId
          ) {
            await forget(remote.deviceId);
          }
        }
        return {
          type: "paired",
          httpBaseUrl: webRemoteOrigin(response.deviceId),
          credential: response.credential,
          serverName: response.serverName,
        };
      } catch (cause) {
        console.warn("[n4] pairing failed", cause);
        return { type: "failed", reason: pairRemoteFailure(cause) };
      }
    },
    identityFingerprint: async (httpBaseUrl) => {
      const deviceId = webRemoteDeviceId(httpBaseUrl);
      const remote = deviceId === undefined ? undefined : await store.get(deviceId);
      return remote ? deviceFingerprint(remote.deviceId, hexToBytes(remote.psk)) : null;
    },
    forgetServer: async (httpBaseUrl) => {
      const deviceId = webRemoteDeviceId(httpBaseUrl);
      if (deviceId !== undefined) await forget(deviceId);
    },
    // Nothing listens on a port here, so no saved address can move.
    proxyMoves: async () => [],
    settleProxyMoves: async () => undefined,
  };

  return {
    fetch: (request) =>
      limited(async () => {
        const deviceId = deviceIdOf(request.url);
        return fetchOverDuplex(() => open(deviceId), request);
      }),
    webSocket: (url, protocols) => {
      const deviceId = deviceIdOf(String(url));
      return new TunnelWebSocket(() => open(deviceId), url, protocols);
    },
    check: () => {
      for (const live of sessions.values()) {
        live.then((session) => session.check()).catch(() => undefined);
      }
    },
    bridge,
  };
}
