// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Spawns and stops a real N4 server process for end-to-end tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const SERVER_BIN = NodePath.join(REPO_ROOT, "apps/server/src/bin.ts");
const SHUTDOWN_GRACE_MS = 5_000;

export async function freePort(): Promise<number> {
  const server = NodeNet.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export interface SeededDevice {
  /** A UUID: the device's TLS PSK identity. */
  readonly id: string;
  readonly psk: Uint8Array;
}

export interface RealServer {
  readonly pid: number;
  readonly serverPort: number;
  readonly gatewayPort: number;
  readonly discoveryPort: number;
  /** A fresh owner bearer token, minted through the CLI. */
  readonly issueToken: () => string;
  /** Runs the server CLI against this server's home and returns its output. */
  readonly cli: (args: ReadonlyArray<string>) => string;
  /**
   * The same without blocking this process, for commands that wait on a stand-in this process
   * serves (such as n4-meet). `input` is written to the CLI's stdin.
   */
  /**
   * Runs the CLI without blocking this process. `respond` sees stdout as it grows; the first
   * string it returns is typed in, and stdin is closed then (or at once without `respond`).
   */
  readonly cliAsync: (
    args: ReadonlyArray<string>,
    respond?: (stdout: string) => string | undefined,
  ) => Promise<string>;
  readonly close: () => Promise<void>;
}

/** An N4 server in a throwaway home, started once its gateway is listening. */
export async function startRealServer(options: {
  readonly devices?: ReadonlyArray<SeededDevice>;
  /** Written as the device list instead of `devices`, such as a file from an older build. */
  readonly devicesFile?: unknown;
  readonly env?: (ports: { readonly gatewayPort: number }) => Record<string, string>;
  /** The log line that means the server is ready; by default the gateway listening. */
  readonly readyLine?: string;
}): Promise<RealServer> {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n4-e2e-"));
  const serverPort = await freePort();
  const gatewayPort = await freePort();
  const discoveryPort = await freePort();
  // Only node on PATH: a test server must not start the developer's agent CLIs. Codex's first-run
  // plugin clone in a fresh HOME outlived SIGTERM, and the server waits for it before exiting.
  const bin = NodePath.join(home, "bin");
  NodeFS.mkdirSync(bin);
  NodeFS.symlinkSync(process.execPath, NodePath.join(bin, "node"));
  const env: NodeJS.ProcessEnv = {
    PATH: bin,
    HOME: home,
    N4_BUILD: "1",
    N4CODE_HOME: NodePath.join(home, ".n4"),
    N4_GATEWAY_PORT: String(gatewayPort),
    N4_DISCOVERY_PORT: String(discoveryPort),
    N4_TUNNEL: "off",
    N4_MEET_URL: "",
    NO_COLOR: "1",
    ...options.env?.({ gatewayPort }),
  };
  const secrets = NodePath.join(home, ".n4", "userdata", "secrets");
  NodeFS.mkdirSync(secrets, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(secrets, "n4-devices.bin"),
    JSON.stringify(
      options.devicesFile ?? {
        version: 2,
        remotePaused: false,
        devices: (options.devices ?? []).map((device) => ({
          id: device.id,
          name: device.id,
          psk: Buffer.from(device.psk).toString("base64url"),
          pairedAt: "1970-01-01T00:00:00.000Z",
        })),
      },
    ),
    { mode: 0o600 },
  );

  const child = NodeChildProcess.spawn(
    process.execPath,
    [SERVER_BIN, "serve", "--port", String(serverPort)],
    { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const log: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const onOutput = (chunk: Buffer) => {
      log.push(String(chunk));
      if (log.join("").includes(options.readyLine ?? "N4 gateway listening")) resolve();
    };
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);
    child.once("exit", (code) => reject(new Error(`server exited with ${code}\n${log.join("")}`)));
  });

  const cli = (args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(process.execPath, [SERVER_BIN, ...args], {
      cwd: home,
      env,
      encoding: "utf8",
    });

  const cliAsync = (
    args: ReadonlyArray<string>,
    respond?: (stdout: string) => string | undefined,
  ) =>
    new Promise<string>((resolve, reject) => {
      const run = NodeChildProcess.execFile(
        process.execPath,
        [SERVER_BIN, ...args],
        { cwd: home, env, encoding: "utf8" },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
      if (!respond) {
        run.stdin?.end();
        return;
      }
      let stdout = "";
      let answered = false;
      run.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
        const input = answered ? undefined : respond(stdout);
        if (input === undefined) return;
        answered = true;
        run.stdin?.end(input);
      });
    });

  return {
    pid: child.pid!,
    serverPort,
    gatewayPort,
    discoveryPort,
    issueToken: () => cli(["auth", "session", "issue", "--token-only", "--ttl", "10m"]).trim(),
    cli,
    cliAsync,
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        // Upstream's shutdown waits for every process the server started; don't let one hang a hook.
        const kill = setTimeout(() => child.kill("SIGKILL"), SHUTDOWN_GRACE_MS);
        await exited;
        clearTimeout(kill);
      }
      NodeFS.rmSync(home, { recursive: true, force: true });
    },
  };
}
