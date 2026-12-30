// @effect-diagnostics nodeBuiltinImport:off - Test harness over real sockets and the openssl CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { acceptTls, connectTls, type TlsConnection } from "./connection.ts";
import type { TlsBackend, TlsInfo } from "./engine.ts";
import { addonBackend, nodeTlsBackend } from "./node.ts";
import { wasmBackend } from "./wasm.ts";

export const ADDON = NodePath.resolve(
  import.meta.dirname,
  "..",
  "out",
  "addon",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The addon is built for this host.
  `${process.platform}-${process.arch}`,
  "n4tls.node",
);
export const addonBuilt = NodeFS.existsSync(ADDON);

/** Every backend this process can run. The addon needs `vp run build:addon` first. */
export function backends(): ReadonlyArray<TlsBackend> {
  return addonBuilt ? [nodeTlsBackend, addonBackend(ADDON)] : [nodeTlsBackend];
}

const WASM = NodePath.resolve(import.meta.dirname, "..", "out", "wasm", "n4tls.wasm");
const wasm = NodeFS.existsSync(WASM) ? await wasmBackend(NodeFS.readFileSync(WASM)) : undefined;

/** `backends()` plus the web app's, which can only connect. It needs `vp run build:wasm` first. */
export function clientBackends(): ReadonlyArray<TlsBackend> {
  return wasm ? [...backends(), wasm] : backends();
}

/**
 * The `openssl` command the policy tests drive: N4_OPENSSL_CLI, else the one built from N4's pinned
 * source (`node scripts/build-openssl.ts cli`), else PATH's. The tests need 3.5 or newer.
 */
export const OPENSSL = (() => {
  const built = NodePath.resolve(import.meta.dirname, "..", "out", "openssl-cli", "bin", "openssl");
  return process.env.N4_OPENSSL_CLI || (NodeFS.existsSync(built) ? built : "openssl");
})();

export const opensslCli = (() => {
  const result = NodeChildProcess.spawnSync(OPENSSL, ["version"], { encoding: "utf8" });
  const match = /^OpenSSL (\d+)\.(\d+)/.exec(result.stdout ?? "");
  return match !== null && (Number(match[1]) > 3 || Number(match[2]) >= 5);
})();

export const IDENTITY = "device-1";
export const PSK = new Uint8Array(32).fill(7);
export const PSK_HEX = Buffer.from(PSK).toString("hex");

export interface EchoServer {
  readonly port: number;
  /** Plaintext the server received, across connections. */
  readonly received: string[];
  readonly accepted: TlsInfo[];
  /** Changes which identities the server knows, as revoking a device does. */
  keys: Map<string, Uint8Array>;
  readonly close: () => Promise<void>;
}

/** A TCP server running `backend` that answers each message with `echo:` and then closes. */
export async function startEchoServer(backend: TlsBackend): Promise<EchoServer> {
  const sockets = new Set<NodeNet.Socket>();
  const state: EchoServer = {
    port: 0,
    received: [],
    accepted: [],
    keys: new Map([[IDENTITY, PSK]]),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const connection = acceptTls({
      backend,
      carrier: { send: (bytes) => socket.write(bytes), close: () => socket.end() },
      lookup: (identity) => state.keys.get(identity),
    });
    connection.secure.then((info) => state.accepted.push(info)).catch(() => undefined);
    connection.onData = (bytes) => {
      const text = new TextDecoder().decode(bytes);
      state.received.push(text);
      connection.write(new TextEncoder().encode(`echo:${text}`));
      connection.close();
    };
    socket.on("data", (chunk) => connection.receive(chunk));
    socket.on("close", () => connection.carrierClosed());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, { port: (server.address() as NodeNet.AddressInfo).port });
}

/** Connects with `backend`, sends `text`, and resolves with the handshake info and the reply. */
export function clientExchange(
  backend: TlsBackend,
  port: number,
  options: { readonly identity?: string; readonly psk?: Uint8Array; readonly text?: string } = {},
): Promise<{ readonly info: TlsInfo; readonly reply: string }> {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    let connection: TlsConnection | undefined;
    socket.on("connect", () => {
      connection = connectTls({
        backend,
        carrier: { send: (bytes) => socket.write(bytes), close: () => socket.end() },
        identity: options.identity ?? IDENTITY,
        psk: options.psk ?? PSK,
      });
      let reply = "";
      connection.onData = (bytes) => {
        reply += new TextDecoder().decode(bytes);
      };
      connection.onClose = (reason) => {
        if (reply === "") reject(new Error(reason));
      };
      connection.secure.then((info) => {
        connection!.onClose = () => resolve({ info, reply });
        connection!.write(new TextEncoder().encode(options.text ?? "hi"));
      }, reject);
      socket.on("data", (chunk) => connection!.receive(chunk));
      socket.on("close", () => connection!.carrierClosed());
    });
  });
}

export interface CliResult {
  readonly code: number | null;
  readonly output: string;
}

/** Runs `openssl s_client` against a local port with stdin `hi` and waits for it to exit. */
export function sClient(port: number, args: ReadonlyArray<string>): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(
      OPENSSL,
      ["s_client", "-connect", `127.0.0.1:${port}`, "-tls1_3", "-ign_eof", ...args],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    // A refused client can exit before it reads this; its exit code and output still tell.
    child.stdin.on("error", () => undefined);
    child.stdin.end("hi\n");
    child.on("close", (code) => resolve({ code, output }));
  });
}

export interface SServer {
  readonly port: number;
  readonly output: () => string;
  readonly close: () => void;
}

/** Runs `openssl s_server` and resolves once it accepts connections. */
export function sServer(args: ReadonlyArray<string>): Promise<SServer> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      OPENSSL,
      ["s_server", "-accept", "127.0.0.1:0", "-tls1_3", "-naccept", "1", ...args],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let output = "";
    let found = false;
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = /ACCEPT 127\.0\.0\.1:(\d+)/.exec(output) ?? /ACCEPT \S*:(\d+)/.exec(output);
      if (!found && match) {
        found = true;
        resolve({ port: Number(match[1]), output: () => output, close: () => child.kill() });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", () => {
      if (!found) reject(new Error(`s_server exited: ${output}`));
    });
  });
}

/** Two connections wired to each other in memory, resolved once both finished the handshake. */
export async function connectedPair(
  server: TlsBackend,
  client: TlsBackend,
): Promise<{ readonly server: TlsConnection; readonly client: TlsConnection }> {
  const ends: { server?: TlsConnection; client?: TlsConnection } = {};
  const carrier = (peer: () => TlsConnection | undefined) => ({
    send: (bytes: Uint8Array) => {
      const copy = bytes.slice();
      setImmediate(() => peer()?.receive(copy));
    },
    close: () => undefined,
  });
  ends.server = acceptTls({
    backend: server,
    carrier: carrier(() => ends.client),
    lookup: (identity) => (identity === IDENTITY ? PSK : undefined),
  });
  ends.client = connectTls({
    backend: client,
    carrier: carrier(() => ends.server),
    identity: IDENTITY,
    psk: PSK,
  });
  await Promise.all([ends.server.secure, ends.client.secure]);
  return { server: ends.server, client: ends.client };
}

/** Connects with `backend` and resolves with the handshake info, then closes. */
export function clientHandshake(
  backend: TlsBackend,
  port: number,
  options: {
    readonly identity?: string;
    readonly psk?: Uint8Array;
    /** Runs on the finished connection before it closes. */
    readonly onSecure?: (connection: TlsConnection) => void;
  } = {},
): Promise<TlsInfo> {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    socket.on("connect", () => {
      const connection = connectTls({
        backend,
        carrier: { send: (bytes) => socket.write(bytes), close: () => socket.end() },
        identity: options.identity ?? IDENTITY,
        psk: options.psk ?? PSK,
      });
      socket.on("data", (chunk) => connection.receive(chunk));
      socket.on("close", () => connection.carrierClosed());
      connection.secure.then((info) => {
        options.onSecure?.(connection);
        connection.close();
        resolve(info);
      }, reject);
    });
  });
}
