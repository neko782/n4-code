import {
  bytesToHex,
  type CarrierSocket,
  createProxySessions,
  decodePairingCode,
  HandshakeFailedError,
  hexToBytes,
  keyFingerprint,
  type LocateGateway,
  pairRemoteWith,
  type ProxiedSocket,
  type ProxySessions,
  RemoteAddressError,
  remoteSessionOptions,
  type SavedRemote,
} from "@t3tools/n4-gateway";
import { isN4Build, N4_BRAND } from "@t3tools/n4-build";
import { meetLocator } from "@t3tools/n4-gateway/meet";
import { generateKeyPair, keyPairFromSecret } from "@t3tools/n4-noise";
import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import { AppState, Linking } from "react-native";
import TcpSocket from "react-native-tcp-socket";

import { whenProtectedDataAvailable } from "../lib/protectedData";
import { installN4UpdateCheck } from "./updates";

/** Keys stay on this device and readable only while it is unlocked once since boot. */
const STORE_OPTIONS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
const IDENTITY_KEY = "n4.identity";
const INDEX_KEY = "n4.remotes";
const remoteKey = (deviceId: string) => `n4.remote.${deviceId}`;

const random = (length: number) => Crypto.getRandomBytes(length);

// Each remote sits under its own key: Android's secure store rejects large single values.
async function readRemotes(): Promise<SavedRemote[]> {
  const index = JSON.parse((await SecureStore.getItemAsync(INDEX_KEY, STORE_OPTIONS)) ?? "[]");
  const remotes: SavedRemote[] = [];
  for (const deviceId of Array.isArray(index) ? index : []) {
    const raw = await SecureStore.getItemAsync(remoteKey(String(deviceId)), STORE_OPTIONS);
    if (raw) remotes.push(JSON.parse(raw) as SavedRemote);
  }
  return remotes;
}

async function writeRemote(remote: SavedRemote, all: ReadonlyArray<SavedRemote>): Promise<void> {
  await SecureStore.setItemAsync(remoteKey(remote.deviceId), JSON.stringify(remote), STORE_OPTIONS);
  await SecureStore.setItemAsync(
    INDEX_KEY,
    JSON.stringify(all.map((entry) => entry.deviceId)),
    STORE_OPTIONS,
  );
}

let identityPromise: Promise<Uint8Array> | undefined;
function identitySecret(): Promise<Uint8Array> {
  identityPromise ??= (async () => {
    const saved = await SecureStore.getItemAsync(IDENTITY_KEY, STORE_OPTIONS);
    if (saved) return hexToBytes(saved);
    const secret = generateKeyPair(random).secretKey;
    await SecureStore.setItemAsync(IDENTITY_KEY, bytesToHex(secret), STORE_OPTIONS);
    return secret;
  })();
  identityPromise.catch(() => {
    identityPromise = undefined;
  });
  return identityPromise;
}

/** This phone's device key fingerprint as servers list it, or null before it has one. */
export async function n4IdentityFingerprint(): Promise<string | null> {
  const saved = await SecureStore.getItemAsync(IDENTITY_KEY, STORE_OPTIONS);
  return saved ? keyFingerprint(keyPairFromSecret(hexToBytes(saved)).publicKey) : null;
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

async function startProxy(remote: SavedRemote, secret: Uint8Array): Promise<number> {
  const sessions = createProxySessions(
    remoteSessionOptions({
      remote,
      identitySecret: secret,
      createSocket,
      locate,
      random,
      onMoved: (gatewayUrl) => {
        void persistMove(remote.deviceId, gatewayUrl);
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

async function persistMove(deviceId: string, gatewayUrl: string): Promise<void> {
  const remotes = await readRemotes();
  const remote = remotes.find((entry) => entry.deviceId === deviceId);
  if (remote) await writeRemote({ ...remote, gatewayUrl }, remotes);
}

/**
 * iOS suspends the app's sockets in the background. On return, drop each Noise session (its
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
    const remotes = await readRemotes();
    if (remotes.length === 0) return;
    const secret = await identitySecret();
    for (const remote of remotes) {
      if (!proxies.has(remote.port)) await startProxy(remote, secret).catch(() => undefined);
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
  | "unreachable";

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
    : cause instanceof HandshakeFailedError
      ? "rejected"
      : "unreachable";

/** Spends a pairing code, saves the server's keys and opens its loopback proxy. */
export async function pairN4Server(input: {
  readonly code: string;
  readonly address?: string | undefined;
}): Promise<N4PairResult> {
  if (decodePairingCode(input.code) === undefined)
    return { type: "failed", reason: "invalid-code" };
  try {
    const secret = await identitySecret();
    const { response, gatewayUrl } = await pairRemoteWith({
      code: input.code,
      address: input.address,
      name: Device.deviceName?.trim() || Device.modelName?.trim() || "Phone",
      staticKeyPair: keyPairFromSecret(secret),
      createSocket,
      locate,
      random,
    });
    const remotes = (await readRemotes()).filter(
      (remote) => remote.serverPublicKey !== response.serverPublicKey,
    );
    for (const [port, running] of proxies) {
      if (running.remote.serverPublicKey === response.serverPublicKey) await closeProxy(port);
    }
    const draft: SavedRemote = {
      deviceId: response.deviceId,
      serverName: response.serverName,
      serverPublicKey: response.serverPublicKey,
      psk: response.psk,
      directoryKey: response.directoryKey,
      gatewayUrl,
      port: 0,
    };
    const port = await startProxy(draft, secret);
    const saved = { ...draft, port };
    await writeRemote(saved, [...remotes, saved]);
    return {
      type: "paired",
      httpBaseUrl: `http://127.0.0.1:${port}`,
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
  let port: number;
  try {
    const url = new URL(httpBaseUrl);
    if (url.hostname !== "127.0.0.1") return;
    port = Number(url.port);
  } catch {
    return;
  }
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
