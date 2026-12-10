// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Drives a real N4 server process over real sockets.
// N4.md: nothing leaves loopback unencrypted. A real N4 server's device traffic crosses a capturing
// relay (the public network); every captured byte after the upgrade must be a TLS 1.3 record of
// one PSK handshake with the N4 policy, no credential may appear in it, and only the gateway may
// listen beyond loopback.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import { blake2b } from "@noble/hashes/blake2.js";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import { startClientProxy, type RunningClientProxy } from "./node/clientProxy.ts";
import { startRealServer, type RealServer } from "./realServer.testkit.ts";

const encoder = new TextEncoder();
const DEVICE_ID = "6f1d2c3b-4a59-4e68-8f7a-9b0c1d2e3f40";

const RecordType = { ChangeCipherSpec: 20, Alert: 21, Handshake: 22, ApplicationData: 23 } as const;
// IANA TLS registries.
const TLS13 = 0x0304;
const CHACHA20_POLY1305_SHA256 = 0x1303;
const SECP384R1_MLKEM1024 = 0x11ed;
const Extension = {
  SupportedGroups: 10,
  PreSharedKey: 41,
  EarlyData: 42,
  SupportedVersions: 43,
  PskKeyExchangeModes: 45,
  KeyShare: 51,
} as const;

interface TlsRecord {
  readonly type: number;
  readonly body: Buffer;
}

/** Splits a byte stream into TLS records and fails on any byte that is not part of one. */
function parseTlsRecords(stream: Buffer): TlsRecord[] {
  const records: TlsRecord[] = [];
  let offset = 0;
  while (offset < stream.length) {
    expect(stream.length - offset, "capture ends inside a record header").toBeGreaterThanOrEqual(5);
    const type = stream[offset]!;
    const version = stream.readUInt16BE(offset + 1);
    const length = stream.readUInt16BE(offset + 3);
    expect(Object.values(RecordType)).toContain(type);
    expect([0x0301, 0x0303]).toContain(version);
    expect(length).toBeLessThanOrEqual(16384 + 256);
    const body = stream.subarray(offset + 5, offset + 5 + length);
    expect(body.length, "capture ends inside a record").toBe(length);
    records.push({ type, body });
    offset += 5 + length;
  }
  return records;
}

/** A ClientHello or ServerHello's fields, read by the TLS 1.3 wire layout (RFC 8446 §4.1). */
function parseHello(record: TlsRecord, kind: 1 | 2) {
  expect(record.type).toBe(RecordType.Handshake);
  const body = record.body;
  expect(body[0], "handshake message type").toBe(kind);
  let cursor = 4 + 2 + 32; // type, length, legacy_version, random
  cursor += 1 + body[cursor]!; // legacy_session_id
  let suites: number[];
  if (kind === 1) {
    const length = body.readUInt16BE(cursor);
    suites = Array.from({ length: length / 2 }, (_, index) =>
      body.readUInt16BE(cursor + 2 + index * 2),
    );
    cursor += 2 + length;
    cursor += 1 + body[cursor]!; // legacy_compression_methods
  } else {
    suites = [body.readUInt16BE(cursor)];
    cursor += 2 + 1;
  }
  const extensions = new Map<number, Buffer>();
  const end = cursor + 2 + body.readUInt16BE(cursor);
  cursor += 2;
  while (cursor < end) {
    const type = body.readUInt16BE(cursor);
    const length = body.readUInt16BE(cursor + 2);
    extensions.set(type, body.subarray(cursor + 4, cursor + 4 + length));
    cursor += 4 + length;
  }
  return { suites, extensions };
}

const u16List = (bytes: Buffer, lengthBytes: 1 | 2) =>
  Array.from({ length: (bytes.length - lengthBytes) / 2 }, (_, index) =>
    bytes.readUInt16BE(lengthBytes + index * 2),
  );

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
  const psk = blake2b(encoder.encode("leak-test psk"), { dkLen: 32 });
  let real: RealServer | undefined;
  let relay: Awaited<ReturnType<typeof startCapturingRelay>> | undefined;
  let proxy: RunningClientProxy | undefined;
  let token = "";

  beforeAll(async () => {
    real = await startRealServer({ devices: [{ id: DEVICE_ID, psk }] });
    token = real.issueToken();
    expect(token.length).toBeGreaterThan(20);

    relay = await startCapturingRelay(real.gatewayPort);
    proxy = await startClientProxy({
      url: `ws://127.0.0.1:${relay.port}/`,
      identity: DEVICE_ID,
      psk,
    });
  });

  afterAll(async () => {
    await proxy?.close();
    await relay?.close();
    await real?.close();
  });

  it.skipIf(!NodeFS.existsSync("/proc/net/tcp"))(
    "binds the server to loopback and only the gateway beyond it",
    () => {
      if (!real) throw new Error("server did not start");
      const listening = listeningAddresses(real.pid);
      expect(listening).toContain(`127.0.0.1:${real.serverPort}`);
      const exposed = listening.filter(
        (entry) => !isLoopback(entry.slice(0, entry.lastIndexOf(":"))),
      );
      expect(exposed).toEqual([`0.0.0.0:${real.gatewayPort}`]);
    },
  );

  it("carries authenticated HTTP and WebSocket traffic only as TLS records", async () => {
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
      Buffer.from(psk).toString("hex"),
      Buffer.from(psk).toString("latin1"),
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
    // TLS runs over the binary messages as one byte stream per direction.
    const toGatewayRecords = parseTlsRecords(
      Buffer.concat(outbound.filter((frame) => frame.opcode === 0x2).map((frame) => frame.payload)),
    );
    const toDeviceRecords = parseTlsRecords(
      Buffer.concat(inbound.filter((frame) => frame.opcode === 0x2).map((frame) => frame.payload)),
    );

    // One plaintext hello each way; everything after is encrypted (or the compat CCS).
    const [clientHello, ...clientRest] = toGatewayRecords;
    const [serverHello, ...serverRest] = toDeviceRecords;
    const client = parseHello(clientHello!, 1);
    const server = parseHello(serverHello!, 2);
    for (const record of [...clientRest, ...serverRest]) {
      expect([RecordType.ApplicationData, RecordType.ChangeCipherSpec]).toContain(record.type);
    }
    expect(
      clientRest.filter((record) => record.type === RecordType.ApplicationData).length,
    ).toBeGreaterThan(3);

    // The client offers only the N4 policy: TLS 1.3, one suite, one group, psk_dhe_ke, no 0-RTT.
    expect(client.suites.filter((suite) => suite !== 0x00ff)).toEqual([CHACHA20_POLY1305_SHA256]);
    expect(u16List(client.extensions.get(Extension.SupportedGroups)!, 2)).toEqual([
      SECP384R1_MLKEM1024,
    ]);
    expect(u16List(client.extensions.get(Extension.SupportedVersions)!, 1)).toEqual([TLS13]);
    expect([...client.extensions.get(Extension.PskKeyExchangeModes)!]).toEqual([1, 1]);
    expect(client.extensions.has(Extension.EarlyData)).toBe(false);
    // The PSK identity travels in clear, as TLS 1.3 sends it: the device id, nothing secret.
    expect(client.extensions.get(Extension.PreSharedKey)!.includes(DEVICE_ID)).toBe(true);

    // The server picked the PSK with the hybrid key exchange and ChaCha20-Poly1305.
    expect(server.suites).toEqual([CHACHA20_POLY1305_SHA256]);
    expect(server.extensions.get(Extension.SupportedVersions)!.readUInt16BE(0)).toBe(TLS13);
    expect(server.extensions.get(Extension.KeyShare)!.readUInt16BE(0)).toBe(SECP384R1_MLKEM1024);
    expect(server.extensions.get(Extension.PreSharedKey)!.readUInt16BE(0)).toBe(0);
    // ML-KEM-1024 ciphertext (1568) plus an uncompressed P-384 point (97).
    expect(server.extensions.get(Extension.KeyShare)!.readUInt16BE(2)).toBe(1568 + 97);
  });
});
