// @effect-diagnostics globalFetch:off nodeBuiltinImport:off - Drives a real N4 server process over real sockets, beside a stand-in n4-meet directory.
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { WebSocket } from "ws";

import {
  encodeDiscoveryReply,
  encodeDiscoveryRequest,
  parseDiscoveryReply,
  parseDiscoveryRequest,
  type DiscoverySecret,
} from "./discovery.ts";
import type { CarrierSocket } from "./mux.ts";
import { encodeMeetRecord, meetId, meetLocator, verifyMeetAnnounce } from "./meet.ts";
import { discoverOnLan } from "./node/discovery.ts";
import { pairRemote, startRemoteProxy } from "./node/remote.ts";
import {
  gatewayUrlFromAddress,
  PAIR_LOCATE_INTERVAL_MS,
  PAIR_LOCATE_WINDOW_MS,
  pairRemoteWith,
  RemoteAddressError,
} from "./remote.ts";
import { pairDevice } from "./pairDevice.ts";
import { nodeTlsBackend } from "@t3tools/n4-tls/node";
import {
  decodeBase32,
  decodePairingCode,
  encodeBase32,
  encodePairingCode,
  deviceFingerprint,
  hexToBytes,
} from "./pairing.ts";
import { freePort, startRealServer, type RealServer } from "./realServer.testkit.ts";

const createSocket = (url: string) => new WebSocket(url) as unknown as CarrierSocket;

describe("pairing codes", () => {
  it("round-trips base32 and tolerates how people paste codes", () => {
    const secret = Uint8Array.from({ length: 32 }, (_, index) => index * 7);
    expect(decodeBase32(encodeBase32(secret))).toEqual(secret);
    // RFC 4648 §10 test vector, lowercase and unpadded.
    expect(encodeBase32(new TextEncoder().encode("foobar"))).toBe("mzxw6ytboi");
    const code = encodePairingCode(secret);
    expect(code).toMatch(/^n4pair:[a-z2-7]{52}$/);
    expect(decodePairingCode(`  ${code.toUpperCase().replace(/(.{8})/g, "$1-")} `)).toEqual(secret);
    expect(decodePairingCode(code.slice(0, -1))).toBeUndefined();
    expect(decodePairingCode("n4pair:0189")).toBeUndefined();
  });

  it("reads the server addresses people type", () => {
    expect(gatewayUrlFromAddress(" 192.168.1.20 ")).toBe("ws://192.168.1.20:4774/");
    expect(gatewayUrlFromAddress("box.lan:9000")).toBe("ws://box.lan:9000/");
    expect(gatewayUrlFromAddress("https://a.trycloudflare.com/x?y")).toBe(
      "wss://a.trycloudflare.com/",
    );
    expect(() => gatewayUrlFromAddress("ftp://box")).toThrow();
  });
});

describe("locating a server to pair with", () => {
  const pairWith = (answers: ReadonlyArray<ReadonlyArray<string> | Error>) => {
    let clock = 0;
    const lookups: number[] = [];
    const dialed: string[] = [];
    const result = pairRemoteWith({
      code: encodePairingCode(new Uint8Array(32).fill(3)),
      name: "Phone",
      backend: nodeTlsBackend,
      createSocket: (url) => {
        dialed.push(url);
        throw new Error("dialed");
      },
      locate: async () => {
        const answer = answers[Math.min(lookups.push(clock) - 1, answers.length - 1)]!;
        if (answer instanceof Error) throw answer;
        return answer;
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    return { result, lookups, dialed };
  };

  it("keeps asking until a server that just came online announces the code", async () => {
    const { result, lookups, dialed } = pairWith([[], new Error("offline"), ["wss://x.test/"]]);
    await expect(result).rejects.toThrow("dialed");
    expect(lookups).toEqual([0, PAIR_LOCATE_INTERVAL_MS, 2 * PAIR_LOCATE_INTERVAL_MS]);
    expect(dialed).toHaveLength(1);
    expect(dialed[0]).toMatch(/^wss:\/\/x\.test\//);
  });

  it("asks for an address once the search window has passed", async () => {
    const { result, lookups, dialed } = pairWith([[]]);
    await expect(result).rejects.toBeInstanceOf(RemoteAddressError);
    expect(lookups.at(-1)).toBeLessThanOrEqual(PAIR_LOCATE_WINDOW_MS);
    expect(lookups.at(-1)! + PAIR_LOCATE_INTERVAL_MS).toBeGreaterThan(PAIR_LOCATE_WINDOW_MS);
    expect(dialed).toEqual([]);
  });
});

describe("LAN discovery messages", () => {
  it("answers only holders of the secret", () => {
    const subject: DiscoverySecret = { kind: "pairing", secret: new Uint8Array(32).fill(1) };
    const other: DiscoverySecret = { kind: "directory", secret: subject.secret };
    expect(parseDiscoveryRequest(encodeDiscoveryRequest(subject))).not.toEqual(
      parseDiscoveryRequest(encodeDiscoveryRequest(other)),
    );
    const reply = encodeDiscoveryReply(subject, 4774);
    expect(parseDiscoveryReply(subject, reply)).toBe(4774);
    expect(parseDiscoveryReply(other, reply)).toBeUndefined();
    reply[reply.length - 1]! ^= 1;
    expect(parseDiscoveryReply(subject, reply)).toBeUndefined();
  });
});

/** An in-memory n4-meet directory that checks writes like the Worker does. */
async function startMeetStub() {
  const records = new Map<string, Uint8Array>();
  const waiters: Array<() => void> = [];
  const server = NodeHttp.createServer((request, response) => {
    const id = /^\/v1\/([0-9a-f]{32})$/.exec(request.url ?? "")?.[1] ?? "";
    if (request.method === "GET") {
      const record = records.get(id);
      response.writeHead(record ? 200 : 404).end(record);
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const announce = verifyMeetAnnounce(id, new Uint8Array(Buffer.concat(chunks)));
      if (!announce) return void response.writeHead(403).end();
      if (announce.ttlSeconds === 0) records.delete(id);
      else records.set(id, encodeMeetRecord(announce.seq, announce.blob));
      response.writeHead(204).end();
      for (const wake of waiters.splice(0)) wake();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    /** Resolves once the record under `id` is present, or absent with `present` false. */
    until: async (id: string, present = true) => {
      while (records.has(id) !== present) await new Promise<void>((wake) => waiters.push(wake));
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("N4 pairing and device control (real server)", () => {
  let real: RealServer | undefined;
  let meet: Awaited<ReturnType<typeof startMeetStub>> | undefined;
  let owner = "";

  const api = async (path: string, body?: unknown, token = owner, base?: string) => {
    const response = await fetch(`${base ?? `http://127.0.0.1:${real!.serverPort}`}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as any };
  };

  const pair = (code: string, name = "Test phone") =>
    pairDevice({
      gatewayUrl: `ws://127.0.0.1:${real!.gatewayPort}`,
      code,
      name,
      backend: nodeTlsBackend,
      createSocket,
    });

  beforeAll(async () => {
    meet = await startMeetStub();
    real = await startRealServer({
      env: ({ gatewayPort }) => ({
        N4_MEET_URL: meet!.url,
        N4_PUBLIC_URL: `ws://127.0.0.1:${gatewayPort}`,
      }),
    });
    owner = real.issueToken();
  });

  afterAll(async () => {
    await real?.close();
    await meet?.close();
  });

  it("pairs a device once, then lists, renames and revokes it", async () => {
    const empty = await api("/api/n4/devices");
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({
      remotePaused: false,
      gatewayPort: real!.gatewayPort,
      gatewayUnavailable: null,
      publicUrls: [`ws://127.0.0.1:${real!.gatewayPort}`],
      devices: [],
    });

    const { body: issued } = await api("/api/n4/pairing", {});
    expect(issued.code).toMatch(/^n4pair:/);
    const found = await discoverOnLan(
      { kind: "pairing", secret: decodePairingCode(issued.code)! },
      { targets: ["127.0.0.1"], port: real!.discoveryPort },
    );
    expect(found).toEqual({ host: "127.0.0.1", port: real!.gatewayPort });

    const { response: paired, gatewayUrl } = await pairRemote({
      code: issued.code,
      address: `127.0.0.1:${real!.gatewayPort}`,
      name: "Test phone",
    });
    expect(paired.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(paired.psk).toMatch(/^[0-9a-f]{64}$/);
    expect(paired.directoryKey).toMatch(/^[0-9a-f]{64}$/);
    const again = await discoverOnLan(
      { kind: "directory", secret: hexToBytes(paired.directoryKey) },
      { targets: ["127.0.0.1"], port: real!.discoveryPort },
    );
    expect(again?.port).toBe(real!.gatewayPort);
    await expect(pair(issued.code)).rejects.toThrow();

    const proxy = await startRemoteProxy({ remote: { ...paired, gatewayUrl, port: 0 } });
    try {
      const exchange = await fetch(`${proxy.origin}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token: paired.credential,
          subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
          requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        }),
      });
      expect(exchange.status).toBe(200);
      const deviceToken = ((await exchange.json()) as { access_token: string }).access_token;

      const granted = await api("/api/auth/session", undefined, deviceToken, proxy.origin);
      expect(granted.body.permissions).toContain("orchestration:operate");
      expect(granted.body.permissions).not.toContain("relay:write");
      expect(granted.body.permissions).not.toContain("relay:configure");

      const listed = await api("/api/n4/devices", undefined, deviceToken, proxy.origin);
      expect(listed.body.devices).toEqual([
        expect.objectContaining({
          id: paired.deviceId,
          name: "Test phone",
          fingerprint: deviceFingerprint(paired.deviceId, hexToBytes(paired.psk)),
          online: true,
        }),
      ]);

      const renamed = await api("/api/n4/devices/rename", {
        id: paired.deviceId,
        name: "Work phone",
      });
      expect(renamed.body.devices[0].name).toBe("Work phone");
      expect((await api("/api/n4/devices/rename", { id: "missing", name: "x" })).status).toBe(400);

      const revoked = await api("/api/n4/devices/revoke", { id: paired.deviceId });
      expect(revoked.body.devices).toEqual([]);
      await expect(fetch(`${proxy.origin}/api/auth/session`)).rejects.toThrow();
      const session = await api("/api/auth/session", undefined, deviceToken);
      expect(session.body.authenticated).toBe(false);
    } finally {
      await proxy.close();
    }
  });

  it("rotates the directory key on revoke and locks the revoked device out", async () => {
    const pairOne = async (name: string) => {
      const { body: issued } = await api("/api/n4/pairing", {});
      return pairRemote({ code: issued.code, address: `127.0.0.1:${real!.gatewayPort}`, name });
    };
    const kept = await pairOne("Kept phone");
    const gone = await pairOne("Gone phone");
    const oldKey = kept.response.directoryKey;
    expect(gone.response.directoryKey).toBe(oldKey);
    const oldId = meetId({ kind: "directory", secret: hexToBytes(oldKey) });
    await meet!.until(oldId);

    const rotated: string[] = [];
    const keptProxy = await startRemoteProxy({
      remote: { ...kept.response, gatewayUrl: kept.gatewayUrl, port: 0 },
      onDirectoryKey: (key) => rotated.push(key),
    });
    const goneProxy = await startRemoteProxy({
      remote: { ...gone.response, gatewayUrl: gone.gatewayUrl, port: 0 },
    });
    try {
      expect((await fetch(`${keptProxy.origin}/api/auth/session`)).status).toBe(200);
      expect((await fetch(`${goneProxy.origin}/api/auth/session`)).status).toBe(200);

      await api("/api/n4/devices/revoke", { id: gone.response.deviceId });
      // A new connection presents the deleted PSK and fails; there is no ticket to resume.
      await expect(fetch(`${goneProxy.origin}/api/auth/session`)).rejects.toThrow();

      // The notice went out on the kept session before this response did.
      expect((await fetch(`${keptProxy.origin}/api/auth/session`)).status).toBe(200);
      expect(rotated).toHaveLength(1);
      const newKey = rotated[0]!;
      expect(newKey).not.toBe(oldKey);
      await meet!.until(meetId({ kind: "directory", secret: hexToBytes(newKey) }));
      await meet!.until(oldId, false);

      // A device that missed the notice still finds the server on the LAN with the old key.
      const stale = await discoverOnLan(
        { kind: "directory", secret: hexToBytes(oldKey) },
        { targets: ["127.0.0.1"], port: real!.discoveryPort },
      );
      expect(stale?.port).toBe(real!.gatewayPort);
    } finally {
      await keptProxy.close();
      await goneProxy.close();
      await api("/api/n4/devices/revoke", { id: kept.response.deviceId });
    }
  });

  it("drops devices paired by the old Noise gateway instead of failing to start", async () => {
    const legacy = await startRealServer({
      devicesFile: {
        version: 1,
        remotePaused: false,
        devices: [{ id: "old", name: "Old phone", publicKey: "AAAA", psk: "AAAA", pairedAt: "x" }],
      },
    });
    try {
      const token = legacy.issueToken();
      const listed = await api(
        "/api/n4/devices",
        undefined,
        token,
        `http://127.0.0.1:${legacy.serverPort}`,
      );
      expect(listed.body.devices).toEqual([]);
    } finally {
      await legacy.close();
    }
  });

  it("pairs and reconnects through the n4-meet directory when the LAN finds nothing", async () => {
    const publicUrl = `ws://127.0.0.1:${real!.gatewayPort}`;
    const lookup = meetLocator(meet!.url)!;
    const silentLan = await freePort();
    const { body: issued } = await api("/api/n4/pairing", {});
    await meet!.until(meetId({ kind: "pairing", secret: decodePairingCode(issued.code)! }));

    const { response: paired, gatewayUrl } = await pairRemote({
      code: issued.code,
      name: "Meet phone",
      discoveryPort: silentLan,
      lookup,
    });
    expect(gatewayUrl).toBe(publicUrl);

    const directoryId = meetId({ kind: "directory", secret: hexToBytes(paired.directoryKey) });
    await meet!.until(directoryId);
    const moved: string[] = [];
    const proxy = await startRemoteProxy({
      remote: { ...paired, gatewayUrl: "ws://127.0.0.1:1", port: 0 },
      discoveryPort: silentLan,
      lookup,
      onMoved: (url) => moved.push(url),
    });
    try {
      const session = await fetch(`${proxy.origin}/api/auth/session`);
      expect(session.status).toBe(200);
      expect(moved).toEqual([publicUrl]);
    } finally {
      await proxy.close();
    }

    await api("/api/n4/remote", { paused: true });
    await meet!.until(directoryId, false);
    await api("/api/n4/remote", { paused: false });
    await meet!.until(directoryId);
  });

  it("refuses unknown codes and pairing while remote access is paused", async () => {
    const unknown = encodePairingCode(new Uint8Array(32));
    await expect(pair(unknown)).rejects.toThrow();

    const { body: issued } = await api("/api/n4/pairing", {});
    const paused = await api("/api/n4/remote", { paused: true });
    expect(paused.body.remotePaused).toBe(true);
    await expect(pair(issued.code)).rejects.toThrow();
    expect((await api("/api/n4/pairing", {})).status).toBe(400);

    expect(real!.cli(["n4", "remote", "resume"])).toContain("Remote access: on");
    const fromCli = JSON.parse(real!.cli(["n4", "pair", "--json"])) as { code: string };
    expect(decodePairingCode(fromCli.code)).toBeDefined();
  });
});

describe("N4 gateway port conflict (real server)", () => {
  it("reports remote access as unavailable with the reason", async () => {
    const blocker = NodeNet.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "0.0.0.0", resolve));
    const { port } = blocker.address() as NodeNet.AddressInfo;
    const real = await startRealServer({
      env: () => ({ N4_GATEWAY_PORT: String(port) }),
      readyLine: "N4 gateway did not start",
    });
    try {
      const response = await fetch(`http://127.0.0.1:${real.serverPort}/api/n4/devices`, {
        headers: { authorization: `Bearer ${real.issueToken()}` },
      });
      expect(await response.json()).toMatchObject({
        gatewayPort: null,
        gatewayUnavailable: { reason: "portInUse", port },
      });
      expect(real.cli(["n4", "devices", "list"])).toContain(
        `Remote access: unavailable, port ${port} is already in use`,
      );
    } finally {
      await real.close();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
