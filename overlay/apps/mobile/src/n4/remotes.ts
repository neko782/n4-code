import {
  type CarrierSocket,
  createProxySessions,
  decodePairingCode,
  deviceFingerprint,
  hexToBytes,
  isDeviceId,
  listenForRemote,
  type LocateGateway,
  movedRemote,
  pairRemoteFailure,
  type PairRemoteFailure,
  pairRemoteWith,
  pendingProxyMoves,
  type ProxiedSocket,
  type ProxySessions,
  remoteAnswersAt,
  remoteSessionOptions,
  type SavedRemote,
  settleProxyMoves,
} from "@t3tools/n4-gateway";
import { N4_BRAND } from "@t3tools/n4-build";
import { meetLocator } from "@t3tools/n4-gateway/meet";
import { nativeBackend, type NativeTls } from "@t3tools/n4-tls";
import { requireNativeModule } from "expo";
import { getRandomValues } from "expo-crypto";
import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import { AppState } from "react-native";
import TcpSocket from "react-native-tcp-socket";

import { whenProtectedDataAvailable } from "../lib/protectedData";
import { holdConnection, releaseConnection } from "./background";

/** Keys stay on this device and readable only while it is unlocked once since boot. */
const STORE_OPTIONS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
// Left by the Noise gateway: an X448 identity no TLS server accepts.
const LEGACY_IDENTITY_KEY = "n4.identity";
const INDEX_KEY = "n4.remotes";
const remoteKey = (deviceId: string) => `n4.remote.${deviceId}`;

// TLS comes from OpenSSL in packages/n4-tls's native module; React Native has none of its own.
let tlsBackend: ReturnType<typeof nativeBackend> | undefined;
const backend = () =>
  (tlsBackend ??= nativeBackend("openssl-mobile", requireNativeModule<NativeTls<number>>("N4Tls")));

const isSavedRemote = (value: unknown): value is SavedRemote => {
  if (typeof value !== "object" || value === null) return false;
  const remote = value as Record<string, unknown>;
  return (
    isDeviceId(remote.deviceId) &&
    typeof remote.psk === "string" &&
    typeof remote.directoryKey === "string" &&
    typeof remote.gatewayUrl === "string" &&
    typeof remote.serverName === "string" &&
    typeof remote.port === "number" &&
    (remote.formerPorts === undefined ||
      (Array.isArray(remote.formerPorts) &&
        remote.formerPorts.every((port) => typeof port === "number"))) &&
    !("serverPublicKey" in remote)
  );
};

// Each remote sits under its own key: Android's secure store rejects large single values.
async function readRemotes(): Promise<SavedRemote[]> {
  const index = JSON.parse((await SecureStore.getItemAsync(INDEX_KEY, STORE_OPTIONS)) ?? "[]");
  const remotes: SavedRemote[] = [];
  for (const deviceId of Array.isArray(index) ? index : []) {
    const raw = await SecureStore.getItemAsync(remoteKey(String(deviceId)), STORE_OPTIONS);
    const remote: unknown = raw ? JSON.parse(raw) : undefined;
    if (isSavedRemote(remote)) remotes.push(remote);
  }
  return remotes;
}

/** Servers paired before the TLS gateway hold keys no server accepts any more; they pair again. */
async function dropLegacyRemotes(): Promise<void> {
  if (!(await SecureStore.getItemAsync(LEGACY_IDENTITY_KEY, STORE_OPTIONS))) return;
  const index = JSON.parse((await SecureStore.getItemAsync(INDEX_KEY, STORE_OPTIONS)) ?? "[]");
  for (const deviceId of Array.isArray(index) ? index : []) {
    await SecureStore.deleteItemAsync(remoteKey(String(deviceId)), STORE_OPTIONS);
  }
  await SecureStore.deleteItemAsync(INDEX_KEY, STORE_OPTIONS);
  await SecureStore.deleteItemAsync(LEGACY_IDENTITY_KEY, STORE_OPTIONS);
}

async function writeRemote(remote: SavedRemote, all: ReadonlyArray<SavedRemote>): Promise<void> {
  await SecureStore.setItemAsync(remoteKey(remote.deviceId), JSON.stringify(remote), STORE_OPTIONS);
  await SecureStore.setItemAsync(
    INDEX_KEY,
    JSON.stringify(all.map((entry) => entry.deviceId)),
    STORE_OPTIONS,
  );
}

/** This phone's fingerprint on the server behind a loopback proxy, as that server lists it. */
export async function n4IdentityFingerprint(httpBaseUrl: string): Promise<string | null> {
  const port = loopbackPort(httpBaseUrl);
  if (port === undefined) return null;
  const remote = (await readRemotes()).find((saved) => remoteAnswersAt(saved, port));
  return remote ? deviceFingerprint(remote.deviceId, hexToBytes(remote.psk)) : null;
}

function loopbackPort(httpBaseUrl: string): number | undefined {
  if (!URL.canParse(httpBaseUrl)) return undefined;
  const url = new URL(httpBaseUrl);
  return url.hostname === "127.0.0.1" ? Number(url.port) : undefined;
}

const createSocket = (url: string) => new WebSocket(url) as unknown as CarrierSocket;

/** Where else a server may be: the build's n4-meet directory. A typed address skips it. */
const locate: LocateGateway = meetLocator(N4_BRAND.meetUrl) ?? (async () => []);

type TcpServer = ReturnType<typeof TcpSocket.createServer>;
type TcpConnection = InstanceType<typeof TcpSocket.Socket>;

/** react-native-tcp-socket takes the write callback third. */
const proxied = (socket: TcpConnection): ProxiedSocket => ({
  write: (bytes, callback) => socket.write(bytes, undefined, () => callback()),
  end: () => socket.end(),
  destroy: () => socket.destroy(),
  pause: () => socket.pause(),
  resume: () => socket.resume(),
  get destroyed() {
    return socket.destroyed;
  },
  on: (event: "data" | "end" | "close" | "error", listener: (chunk: Uint8Array) => void) =>
    socket.on(event, listener as never),
});

interface RunningProxy {
  readonly deviceId: string;
  port: number;
  readonly sessions: ProxySessions;
  server: TcpServer | null;
}

// By device id: a proxy may listen on a port other than the one its environment names.
const proxies = new Map<string, RunningProxy>();

function listen(
  port: number,
  sessions: ProxySessions,
): Promise<{ server: TcpServer; port: number }> {
  return new Promise((resolve, reject) => {
    const server = TcpSocket.createServer((socket) => {
      socket.setNoDelay(true);
      sessions.attach(proxied(socket));
    });
    server.once("error", reject);
    server.listen({ port, host: "127.0.0.1" }, () => {
      const address = server.address();
      resolve({ server, port: address?.port ?? port });
    });
  });
}

/** Listens for a saved server on its saved port, or elsewhere if another app holds that port. */
async function listenFor(remote: SavedRemote, sessions: ProxySessions) {
  const { proxy, moved } = await listenForRemote((port) => listen(port, sessions), remote.port);
  if (moved) {
    console.error(
      `[n4] loopback port ${remote.port} is held by another app; the proxy moved to ${proxy.port}`,
    );
    try {
      await update(remote.deviceId, (saved) => movedRemote(saved, proxy.port));
    } catch (error) {
      proxy.server.close();
      throw error;
    }
    void repointMoved();
  }
  return proxy;
}

/** Repoints saved environments still naming a port their proxy had to leave. */
async function repointMoved(): Promise<void> {
  const moves = pendingProxyMoves(await readRemotes());
  if (moves.length === 0) return;
  try {
    const { repointMovedN4Servers } = await import("./proxyMoves");
    const settled = await repointMovedN4Servers(moves);
    for (const remote of await readRemotes()) {
      await update(remote.deviceId, (saved) => settleProxyMoves(saved, settled));
    }
    if (settled.length < moves.length) {
      console.error("[n4] a saved server's loopback port is taken; its environment was disabled");
    }
  } catch (error) {
    console.error("[n4] could not repoint moved servers", error);
  }
}

async function startProxy(remote: SavedRemote): Promise<number> {
  const sessions = createProxySessions(
    remoteSessionOptions({
      remote,
      backend: backend(),
      createSocket,
      locate,
      onMoved: (gatewayUrl) => {
        void persist(remote.deviceId, { gatewayUrl });
      },
      onDirectoryKey: (directoryKey) => {
        void persist(remote.deviceId, { directoryKey });
      },
    }),
  );
  const { server, port } = await listenFor(remote, sessions);
  const running: RunningProxy = { deviceId: remote.deviceId, port, sessions, server };
  server.on("close", () => {
    running.server = null;
  });
  proxies.set(remote.deviceId, running);
  return port;
}

async function update(deviceId: string, change: (remote: SavedRemote) => SavedRemote) {
  const remotes = await readRemotes();
  const remote = remotes.find((entry) => entry.deviceId === deviceId);
  if (remote === undefined) return;
  const changed = change(remote);
  if (changed !== remote) await writeRemote(changed, remotes);
}

async function persist(deviceId: string, change: Partial<SavedRemote>): Promise<void> {
  await update(deviceId, (remote) => ({ ...remote, ...change }));
}

/**
 * The OS may kill the app's sockets in the background, often without saying so. On return, drop
 * each TLS session that no longer answers and relisten where the loopback listener was closed.
 */
function handleResume(): void {
  // Before anything async: the app reconnects right away and must wait for these checks.
  for (const running of proxies.values()) running.sessions.check();
  void (async () => {
    const remotes = await readRemotes();
    for (const running of proxies.values()) {
      const remote = remotes.find((saved) => saved.deviceId === running.deviceId);
      if (running.server !== null || remote === undefined) continue;
      // Another app may have taken the port while this one was suspended.
      const { server, port } = await listenFor(
        { ...remote, port: running.port },
        running.sessions,
      ).catch((error: unknown) => {
        console.error("[n4] could not reopen a loopback proxy", error);
        return { server: null, port: running.port };
      });
      running.port = port;
      running.server = server;
      server?.on("close", () => {
        running.server = null;
      });
    }
  })();
}

/** Reopens the proxy of every saved server so saved environments reconnect; returns a disposer. */
export function installN4Proxies(): () => void {
  let backgrounded = false;
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") {
      backgrounded = true;
      const open = [...proxies.values()].some((running) => running.sessions.isOpen());
      if (open) void holdConnection();
    }
    if (state === "active" && backgrounded) {
      backgrounded = false;
      releaseConnection();
      handleResume();
    }
  });
  void (async () => {
    await whenProtectedDataAvailable();
    await dropLegacyRemotes();
    for (const remote of await readRemotes()) {
      if (proxies.has(remote.deviceId)) continue;
      await startProxy(remote).catch((error: unknown) => {
        console.error(`[n4] could not open the loopback proxy for "${remote.serverName}"`, error);
      });
    }
    // A move a previous run didn't finish repointing.
    await repointMoved();
  })();
  return () => {
    subscription.remove();
    for (const running of proxies.values()) {
      running.sessions.reset("proxy stopped");
      running.server?.close();
    }
    proxies.clear();
  };
}

export type N4PairFailure = "invalid-code" | PairRemoteFailure;

export type N4PairResult =
  | {
      readonly type: "paired";
      readonly httpBaseUrl: string;
      readonly credential: string;
      readonly serverName: string;
    }
  | { readonly type: "failed"; readonly reason: N4PairFailure };

/** Spends a pairing code, saves the server's keys and opens its loopback proxy. */
export async function pairN4Server(input: {
  readonly code: string;
  readonly address?: string | undefined;
  /** Gets the code to confirm on the server while its owner decides. */
  readonly onConfirmationCode?: ((code: string) => void) | undefined;
}): Promise<N4PairResult> {
  if (decodePairingCode(input.code) === undefined)
    return { type: "failed", reason: "invalid-code" };
  try {
    await dropLegacyRemotes();
    let saved: SavedRemote | undefined;
    const { response } = await pairRemoteWith({
      code: input.code,
      address: input.address,
      name: Device.deviceName?.trim() || Device.modelName?.trim() || "Phone",
      backend: backend(),
      // Not getRandomBytes: in development that can fall back to Math.random.
      randomBytes: (length) => getRandomValues(new Uint8Array(length)),
      createSocket,
      locate,
      onConfirmationCode: input.onConfirmationCode,
      // Saved before the device confirms, so the server never counts a device that kept nothing.
      save: async ({ response: paired, gatewayUrl }) => {
        const draft: SavedRemote = {
          deviceId: paired.deviceId,
          serverName: paired.serverName,
          psk: paired.psk,
          directoryKey: paired.directoryKey,
          gatewayUrl,
          port: 0,
        };
        const port = await startProxy(draft);
        const remote = { ...draft, port };
        try {
          await writeRemote(remote, [...(await readRemotes()), remote]);
        } catch (error) {
          await closeProxy(remote.deviceId);
          throw error;
        }
        saved = remote;
      },
      discard: async () => {
        if (saved) await forgetN4Server(`http://127.0.0.1:${saved.port}`);
      },
    });
    const remote = saved!;
    // A server hands every device the same directory key, so it names the server re-paired.
    const stale = (await readRemotes()).filter(
      (other) =>
        other.directoryKey === response.directoryKey && other.deviceId !== response.deviceId,
    );
    for (const other of stale) await forgetN4Server(`http://127.0.0.1:${other.port}`);
    return {
      type: "paired",
      httpBaseUrl: `http://127.0.0.1:${remote.port}`,
      credential: response.credential,
      serverName: response.serverName,
    };
  } catch (error) {
    const reason = pairRemoteFailure(error);
    console.error(`[n4] pairing failed (${reason})`, error);
    return { type: "failed", reason };
  }
}

async function closeProxy(deviceId: string): Promise<void> {
  const running = proxies.get(deviceId);
  proxies.delete(deviceId);
  running?.sessions.reset("proxy stopped");
  running?.server?.close();
}

/** Stops the proxy behind a removed environment and drops that server's keys. */
export async function forgetN4Server(httpBaseUrl: string): Promise<void> {
  const port = loopbackPort(httpBaseUrl);
  if (port === undefined) return;
  const remotes = await readRemotes();
  const gone = remotes.find((remote) => remoteAnswersAt(remote, port));
  if (!gone) return;
  await closeProxy(gone.deviceId);
  const kept = remotes.filter((remote) => remote !== gone);
  await SecureStore.deleteItemAsync(remoteKey(gone.deviceId), STORE_OPTIONS);
  await SecureStore.setItemAsync(
    INDEX_KEY,
    JSON.stringify(kept.map((remote) => remote.deviceId)),
    STORE_OPTIONS,
  );
}
