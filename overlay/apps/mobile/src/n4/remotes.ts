import {
  type CarrierSocket,
  createProxySessions,
  decodePairingCode,
  deviceFingerprint,
  HandshakeFailedError,
  hexToBytes,
  isDeviceId,
  type LocateGateway,
  PairingRefusedError,
  pairRemoteWith,
  type ProxiedSocket,
  type ProxySessions,
  RemoteAddressError,
  remoteSessionOptions,
  type SavedRemote,
} from "@t3tools/n4-gateway";
import { isN4Build, N4_BRAND } from "@t3tools/n4-build";
import { meetLocator } from "@t3tools/n4-gateway/meet";
import { nativeBackend, type NativeTls } from "@t3tools/n4-tls";
import { requireNativeModule } from "expo";
import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import { AppState, Linking } from "react-native";
import TcpSocket from "react-native-tcp-socket";

import { whenProtectedDataAvailable } from "../lib/protectedData";
import { installN4UpdateCheck } from "./updates";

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
  const remote = (await readRemotes()).find((saved) => saved.port === port);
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
  readonly remote: SavedRemote;
  readonly sessions: ProxySessions;
  server: TcpServer | null;
}

const proxies = new Map<number, RunningProxy>();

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
  const { server, port } = await listen(remote.port, sessions);
  const running: RunningProxy = { remote: { ...remote, port }, sessions, server };
  server.on("close", () => {
    running.server = null;
  });
  proxies.set(port, running);
  return port;
}

async function persist(deviceId: string, change: Partial<SavedRemote>): Promise<void> {
  const remotes = await readRemotes();
  const remote = remotes.find((entry) => entry.deviceId === deviceId);
  if (remote) await writeRemote({ ...remote, ...change }, remotes);
}

/**
 * iOS suspends the app's sockets in the background. On return, drop each TLS session (its
 * WebSocket is likely dead) and relisten where the OS closed the loopback listener.
 */
function handleResume(): void {
  for (const [port, running] of proxies) {
    running.sessions.reset("app resumed");
    if (running.server === null) {
      void listen(port, running.sessions).then(({ server }) => {
        running.server = server;
        server.on("close", () => {
          running.server = null;
        });
      });
    }
  }
}

/**
 * N4's app services, first in the app's list: N4 servers are reached through loopback proxies that
 * must listen before saved environments dial.
 */
export function installN4AppServices(): ReadonlyArray<() => void> {
  return isN4Build()
    ? [installN4Proxies(), installN4UpdateCheck((url) => void Linking.openURL(url))]
    : [];
}

/** Reopens the proxy of every saved server so saved environments reconnect; returns a disposer. */
function installN4Proxies(): () => void {
  let backgrounded = false;
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") backgrounded = true;
    if (state === "active" && backgrounded) {
      backgrounded = false;
      handleResume();
    }
  });
  void (async () => {
    await whenProtectedDataAvailable();
    await dropLegacyRemotes();
    for (const remote of await readRemotes()) {
      if (!proxies.has(remote.port)) await startProxy(remote).catch(() => undefined);
    }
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

export type N4PairFailure =
  | "invalid-code"
  | "not-found"
  | "bad-address"
  | "rejected"
  | "unreachable"
  | "declined"
  | "timeout";

export type N4PairResult =
  | {
      readonly type: "paired";
      readonly httpBaseUrl: string;
      readonly credential: string;
      readonly serverName: string;
    }
  | { readonly type: "failed"; readonly reason: N4PairFailure };

const failureReason = (cause: unknown): N4PairFailure =>
  cause instanceof RemoteAddressError
    ? cause.kind
    : cause instanceof PairingRefusedError
      ? cause.reason
      : cause instanceof HandshakeFailedError
        ? "rejected"
        : "unreachable";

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
          await closeProxy(port);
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
    return { type: "failed", reason: failureReason(error) };
  }
}

async function closeProxy(port: number): Promise<void> {
  const running = proxies.get(port);
  proxies.delete(port);
  running?.sessions.reset("proxy stopped");
  running?.server?.close();
}

/** Stops the proxy behind a removed environment and drops that server's keys. */
export async function forgetN4Server(httpBaseUrl: string): Promise<void> {
  const port = loopbackPort(httpBaseUrl);
  if (port === undefined) return;
  await closeProxy(port);
  const remotes = await readRemotes();
  const gone = remotes.find((remote) => remote.port === port);
  if (!gone) return;
  const kept = remotes.filter((remote) => remote !== gone);
  await SecureStore.deleteItemAsync(remoteKey(gone.deviceId), STORE_OPTIONS);
  await SecureStore.setItemAsync(
    INDEX_KEY,
    JSON.stringify(kept.map((remote) => remote.deviceId)),
    STORE_OPTIONS,
  );
}
