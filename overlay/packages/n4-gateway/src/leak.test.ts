// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Drives a real N4 server process over real sockets.
// N4.md: nothing leaves loopback unencrypted. A real N4 server's device traffic crosses a capturing
// relay (the public network); every captured byte after the upgrade must decrypt as Noise with keys
// rebuilt from the device's seeded handshake, and only the gateway may listen beyond loopback.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { blake2b } from "@noble/hashes/blake2.js";
import { generateKeyPair, HandshakeState, type RandomBytes } from "@t3tools/n4-noise";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import { startClientProxy, type RunningClientProxy } from "./node/clientProxy.ts";
import { decodeFrame, FrameType, PROLOGUE } from "./protocol.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const SERVER_BIN = NodePath.join(REPO_ROOT, "apps/server/src/bin.ts");
const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();

function seededRandom(seed: string): RandomBytes {
  let counter = 0;
  return (length) => blake2b(encoder.encode(`${seed}/${counter++}`), { dkLen: length });
}

async function freePort(): Promise<number> {
  const server = NodeNet.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface Capture {
  readonly toGateway: Buffer[];
  readonly toDevice: Buffer[];
}

/** A plain TCP relay that records both directions; it plays the public network. */
async function startCapturingRelay(targetPort: number) {
  const capture: Capture = { toGateway: [], toDevice: [] };
  let markClosed: () => void = () => undefined;
  const connectionClosed = new Promise<void>((resolve) => (markClosed = resolve));
  const server = NodeNet.createServer((inbound) => {
    inbound.once("close", () => markClosed());
    const outbound = NodeNet.connect(targetPort, "127.0.0.1");
    inbound.on("data", (chunk) => {
      capture.toGateway.push(chunk);
      outbound.write(chunk);
    });
    outbound.on("data", (chunk) => {
      capture.toDevice.push(chunk);
      inbound.write(chunk);
    });
    inbound.on("close", () => outbound.destroy());
    outbound.on("close", () => inbound.destroy());
    inbound.on("error", () => outbound.destroy());
    outbound.on("error", () => inbound.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    capture,
    connectionClosed,
    port: (server.address() as NodeNet.AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface WsFrame {
  readonly opcode: number;
  readonly payload: Uint8Array;
}

function splitHttpHead(stream: Buffer): { head: string; rest: Buffer } {
  const end = stream.indexOf("\r\n\r\n");
  if (end < 0) throw new Error("no HTTP head in capture");
  return { head: stream.subarray(0, end).toString("latin1"), rest: stream.subarray(end + 4) };
}

/** Parses RFC 6455 frames and fails on any byte that is not part of one. */
function parseWebSocketFrames(bytes: Buffer, expectMasked: boolean): WsFrame[] {
  const frames: WsFrame[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const first = bytes[offset] ?? 0;
    const second = bytes[offset + 1] ?? 0;
    expect(first & 0x80, "every frame is final (no fragmentation)").toBe(0x80);
    expect(first & 0x70, "no extensions or RSV bits").toBe(0);
    expect(Boolean(second & 0x80)).toBe(expectMasked);
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      length = bytes.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      length = Number(bytes.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const mask = expectMasked ? bytes.subarray(cursor, cursor + 4) : undefined;
    if (mask) cursor += 4;
    const payload = Uint8Array.from(bytes.subarray(cursor, cursor + length));
    expect(payload.length, "capture ends inside a frame").toBe(length);
    if (mask)
      for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4]!;
    frames.push({ opcode: first & 0x0f, payload });
    offset = cursor + length;
  }
  return frames;
}

/** Listening TCP sockets owned by a process, from /proc (Linux only). */
function listeningAddresses(pid: number): string[] {
  const inodes = new Set<string>();
  for (const fd of NodeFS.readdirSync(`/proc/${pid}/fd`)) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(NodeFS.readlinkSync(`/proc/${pid}/fd/${fd}`));
      if (match?.[1]) inodes.add(match[1]);
    } catch {
      // The descriptor closed while we were reading.
    }
  }
  const listening: string[] = [];
  for (const [file, family] of [
    ["/proc/net/tcp", 4],
    ["/proc/net/tcp6", 6],
  ] as const) {
    for (const line of NodeFS.readFileSync(file, "utf8").trim().split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      const [, local = "", , state, , , , , , inode = ""] = fields;
      if (state !== "0A" || !inodes.has(inode)) continue;
      const [hexAddress = "", hexPort = "0"] = local.split(":");
      listening.push(`${decodeProcAddress(hexAddress, family)}:${Number.parseInt(hexPort, 16)}`);
    }
  }
  return listening;
}

function decodeProcAddress(hex: string, family: 4 | 6): string {
  const bytes = Buffer.from(hex, "hex");
  if (family === 4) return [...bytes.reverse()].join(".");
  const words: string[] = [];
  for (let index = 0; index < 16; index += 4) {
    words.push(
      bytes
        .subarray(index, index + 4)
        .reverse()
        .toString("hex"),
    );
  }
  const full = words.join("");
  if (full === "00000000000000000000000000000001") return "::1";
  if (full === "00000000000000000000000000000000") return "::";
  if (full.startsWith("00000000000000000000ffff")) {
    return `::ffff:${[...Buffer.from(full.slice(24), "hex")].join(".")}`;
  }
  return full;
}

const isLoopback = (address: string) =>
  address.startsWith("127.") || address === "::1" || address.startsWith("::ffff:127.");

describe("N4 leak test (real server)", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n4-leak-"));
  const server = generateKeyPair();
  const device = generateKeyPair();
  const psk = blake2b(encoder.encode("leak-test psk"), { dkLen: 32 });
  const seed = "leak-test device";
  let child: NodeChildProcess.ChildProcess | undefined;
  let serverPort = 0;
  let gatewayPort = 0;
  let relay: Awaited<ReturnType<typeof startCapturingRelay>> | undefined;
  let proxy: RunningClientProxy | undefined;
  let token = "";
  const serverLog: string[] = [];

  const env = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    HOME: home,
    N4_BUILD: "1",
    N4CODE_HOME: NodePath.join(home, ".n4"),
    N4_GATEWAY_PORT: String(gatewayPort),
    NO_COLOR: "1",
  });

  beforeAll(async () => {
    serverPort = await freePort();
    gatewayPort = await freePort();
    const secrets = NodePath.join(home, ".n4", "userdata", "secrets");
    NodeFS.mkdirSync(secrets, { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(secrets, "n4-identity.bin"), server.secretKey, {
      mode: 0o600,
    });
    NodeFS.writeFileSync(
      NodePath.join(secrets, "n4-devices.bin"),
      JSON.stringify({
        version: 1,
        remotePaused: false,
        devices: [
          {
            id: "leak-test-device",
            name: "Leak test",
            publicKey: Buffer.from(device.publicKey).toString("base64url"),
            psk: Buffer.from(psk).toString("base64url"),
            pairedAt: "1970-01-01T00:00:00.000Z",
          },
        ],
      }),
      { mode: 0o600 },
    );

    child = NodeChildProcess.spawn(
      process.execPath,
      [SERVER_BIN, "serve", "--port", String(serverPort)],
      {
        cwd: home,
        env: env(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const spawned = child;
    await new Promise<void>((resolve, reject) => {
      const onOutput = (chunk: Buffer) => {
        serverLog.push(String(chunk));
        if (serverLog.join("").includes("N4 gateway listening")) resolve();
      };
      spawned.stdout?.on("data", onOutput);
      spawned.stderr?.on("data", onOutput);
      spawned.once("exit", (code) =>
        reject(new Error(`server exited with ${code}\n${serverLog.join("")}`)),
      );
    });

    token = NodeChildProcess.execFileSync(
      process.execPath,
      [SERVER_BIN, "auth", "session", "issue", "--token-only", "--ttl", "10m"],
      { cwd: home, env: env(), encoding: "utf8" },
    ).trim();
    expect(token.length).toBeGreaterThan(20);

    relay = await startCapturingRelay(gatewayPort);
    proxy = await startClientProxy({
      url: `ws://127.0.0.1:${relay.port}/`,
      serverStaticKey: server.publicKey,
      staticKeyPair: device,
      psk,
      random: seededRandom(seed),
    });
  });

  afterAll(async () => {
    await proxy?.close();
    await relay?.close();
    if (child?.pid !== undefined && child.exitCode === null) {
      const exited = new Promise((resolve) => child?.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    }
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  it.skipIf(!NodeFS.existsSync("/proc/net/tcp"))(
    "binds the server to loopback and only the gateway beyond it",
    () => {
      const pid = child?.pid;
      if (pid === undefined) throw new Error("server did not start");
      const listening = listeningAddresses(pid);
      expect(listening).toContain(`127.0.0.1:${serverPort}`);
      const exposed = listening.filter(
        (entry) => !isLoopback(entry.slice(0, entry.lastIndexOf(":"))),
      );
      expect(exposed).toEqual([`0.0.0.0:${gatewayPort}`]);
    },
  );

  it("carries authenticated HTTP and WebSocket traffic only as Noise messages", async () => {
    if (!proxy || !relay) throw new Error("setup failed");
    const authorization = { authorization: `Bearer ${token}` };

    const session = await fetch(`${proxy.origin}/api/auth/session`, { headers: authorization });
    expect(session.status).toBe(200);
    const sessionBody = await session.text();
    expect(sessionBody).toContain('"authenticated":true');

    const ticketResponse = await fetch(`${proxy.origin}/api/auth/websocket-ticket`, {
      method: "POST",
      headers: authorization,
    });
    expect(ticketResponse.status).toBe(200);
    const { ticket } = (await ticketResponse.json()) as { ticket: string };

    const socket = new WebSocket(
      `ws://127.0.0.1:${proxy.port}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`,
    );
    const pong = await new Promise<string>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("open", () => socket.send(JSON.stringify({ _tag: "Ping" })));
      socket.on("message", (data) => {
        const text = String(data);
        if (text.includes("Pong")) resolve(text);
      });
    });
    expect(pong).toContain("Pong");
    const socketClosed = new Promise((resolve) => socket.once("close", resolve));
    socket.close();
    await socketClosed;
    await proxy.close();
    await relay.connectionClosed;

    const toGateway = Buffer.concat(relay.capture.toGateway);
    const toDevice = Buffer.concat(relay.capture.toDevice);

    for (const secret of [
      token,
      ticket,
      "Bearer",
      "authorization",
      "wsTicket",
      "/api/auth",
      "Pong",
    ]) {
      expect(toGateway.includes(secret), `raw capture leaks ${secret}`).toBe(false);
      expect(toDevice.includes(secret), `raw capture leaks ${secret}`).toBe(false);
    }
    expect(toDevice.includes(sessionBody.slice(0, 24))).toBe(false);

    const request = splitHttpHead(toGateway);
    const requestLines = request.head.split("\r\n");
    expect(requestLines[0]).toBe("GET / HTTP/1.1");
    const headerNames = requestLines
      .slice(1)
      .map((line) => line.slice(0, line.indexOf(":")).toLowerCase())
      .sort();
    expect(headerNames).toEqual([
      "connection",
      "host",
      "sec-websocket-key",
      "sec-websocket-version",
      "upgrade",
    ]);
    const response = splitHttpHead(toDevice);
    expect(response.head.split("\r\n")[0]).toBe("HTTP/1.1 101 Switching Protocols");

    const outbound = parseWebSocketFrames(request.rest, true);
    const inbound = parseWebSocketFrames(response.rest, false);
    for (const frame of [...outbound, ...inbound]) expect([0x2, 0x8]).toContain(frame.opcode);
    const outboundMessages = outbound
      .filter((frame) => frame.opcode === 0x2)
      .map((frame) => frame.payload);
    const inboundMessages = inbound
      .filter((frame) => frame.opcode === 0x2)
      .map((frame) => frame.payload);

    const shadow = new HandshakeState({
      pattern: "IKhfs+psk2",
      initiator: true,
      prologue: PROLOGUE,
      staticKeyPair: device,
      remoteStaticKey: server.publicKey,
      psk,
      random: seededRandom(seed),
    });
    const [message1, ...outboundTransport] = outboundMessages;
    const [message2, ...inboundTransport] = inboundMessages;
    if (!message1 || !message2) throw new Error("no handshake in capture");
    expect(Buffer.from(shadow.writeMessage()).equals(Buffer.from(message1))).toBe(true);
    shadow.readMessage(message2);
    const keys = shadow.split();

    const plaintextToGateway: Uint8Array[] = [];
    for (const message of outboundTransport) {
      const frame = decodeFrame(keys.send.decryptWithAd(EMPTY, message));
      if (frame.type === FrameType.Data) plaintextToGateway.push(frame.body);
    }
    const plaintextToDevice: Uint8Array[] = [];
    for (const message of inboundTransport) {
      const frame = decodeFrame(keys.receive.decryptWithAd(EMPTY, message));
      if (frame.type === FrameType.Data) plaintextToDevice.push(frame.body);
    }
    const requests = Buffer.concat(plaintextToGateway).toString("latin1");
    const responses = Buffer.concat(plaintextToDevice).toString("latin1");
    expect(requests).toContain(`Bearer ${token}`);
    expect(requests).toContain("wsTicket=");
    // Bodies and the app's WebSocket messages are compressed inside the tunnel; status lines are not.
    expect(responses.match(/HTTP\/1\.1 200 OK/g)).toHaveLength(2);
    expect(responses).toContain("HTTP/1.1 101 Switching Protocols");
  });
});
