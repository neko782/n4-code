// @effect-diagnostics globalFetch:off - Drives a real N4 server process over real sockets.
import { generateKeyPair, type KeyPair } from "@t3tools/n4-noise";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import {
  encodeDiscoveryReply,
  encodeDiscoveryRequest,
  parseDiscoveryReply,
  parseDiscoveryRequest,
  type DiscoverySecret,
} from "./discovery.ts";
import type { CarrierSocket } from "./mux.ts";
import { discoverOnLan } from "./node/discovery.ts";
import { pairRemote, startRemoteProxy } from "./node/remote.ts";
import { gatewayUrlFromAddress } from "./remote.ts";
import { pairDevice } from "./pairDevice.ts";
import {
  decodeBase32,
  decodePairingCode,
  encodeBase32,
  encodePairingCode,
  hexToBytes,
  keyFingerprint,
} from "./pairing.ts";
import { startRealServer, type RealServer } from "./realServer.testkit.ts";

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
    expect(gatewayUrlFromAddress(" 192.168.1.20 ")).toBe("ws://192.168.1.20:3774/");
    expect(gatewayUrlFromAddress("box.lan:9000")).toBe("ws://box.lan:9000/");
    expect(gatewayUrlFromAddress("https://a.trycloudflare.com/x?y")).toBe(
      "wss://a.trycloudflare.com/",
    );
    expect(() => gatewayUrlFromAddress("ftp://box")).toThrow();
  });
});

describe("LAN discovery messages", () => {
  it("answers only holders of the secret", () => {
    const subject: DiscoverySecret = { kind: "pairing", secret: new Uint8Array(32).fill(1) };
    const other: DiscoverySecret = { kind: "directory", secret: subject.secret };
    expect(parseDiscoveryRequest(encodeDiscoveryRequest(subject))).not.toEqual(
      parseDiscoveryRequest(encodeDiscoveryRequest(other)),
    );
    const reply = encodeDiscoveryReply(subject, 3774);
    expect(parseDiscoveryReply(subject, reply)).toBe(3774);
    expect(parseDiscoveryReply(other, reply)).toBeUndefined();
    reply[reply.length - 1]! ^= 1;
    expect(parseDiscoveryReply(subject, reply)).toBeUndefined();
  });
});

describe("N4 pairing and device control (real server)", () => {
  const identity = generateKeyPair();
  let real: RealServer | undefined;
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

  const pair = (code: string, device: KeyPair, name = "Test phone") =>
    pairDevice({
      gatewayUrl: `ws://127.0.0.1:${real!.gatewayPort}`,
      code,
      name,
      staticKeyPair: device,
      createSocket,
    });

  beforeAll(async () => {
    real = await startRealServer({ identity });
    owner = real.issueToken();
  });

  afterAll(async () => {
    await real?.close();
  });

  it("pairs a device once, then lists, renames and revokes it", async () => {
    const empty = await api("/api/n4/devices");
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({
      remotePaused: false,
      gatewayPort: real!.gatewayPort,
      devices: [],
    });

    const { body: issued } = await api("/api/n4/pairing", {});
    expect(issued.code).toMatch(/^n4pair:/);
    const found = await discoverOnLan(
      { kind: "pairing", secret: decodePairingCode(issued.code)! },
      { targets: ["127.0.0.1"], port: real!.discoveryPort },
    );
    expect(found).toEqual({ host: "127.0.0.1", port: real!.gatewayPort });

    const device = generateKeyPair();
    const { response: paired, gatewayUrl } = await pairRemote({
      code: issued.code,
      address: `127.0.0.1:${real!.gatewayPort}`,
      name: "Test phone",
      staticKeyPair: device,
    });
    expect(hexToBytes(paired.serverPublicKey)).toEqual(identity.publicKey);
    expect(paired.directoryKey).toMatch(/^[0-9a-f]{64}$/);
    const again = await discoverOnLan(
      { kind: "directory", secret: hexToBytes(paired.directoryKey) },
      { targets: ["127.0.0.1"], port: real!.discoveryPort },
    );
    expect(again?.port).toBe(real!.gatewayPort);
    await expect(pair(issued.code, generateKeyPair())).rejects.toThrow();

    const proxy = await startRemoteProxy({
      remote: { ...paired, gatewayUrl, port: 0 },
      identitySecret: device.secretKey,
    });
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

      const listed = await api("/api/n4/devices", undefined, deviceToken, proxy.origin);
      expect(listed.body.devices).toEqual([
        expect.objectContaining({
          id: paired.deviceId,
          name: "Test phone",
          fingerprint: keyFingerprint(device.publicKey),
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

  it("refuses unknown codes and pairing while remote access is paused", async () => {
    const unknown = encodePairingCode(new Uint8Array(32));
    await expect(pair(unknown, generateKeyPair())).rejects.toThrow();

    const { body: issued } = await api("/api/n4/pairing", {});
    const paused = await api("/api/n4/remote", { paused: true });
    expect(paused.body.remotePaused).toBe(true);
    await expect(pair(issued.code, generateKeyPair())).rejects.toThrow();
    expect((await api("/api/n4/pairing", {})).status).toBe(400);

    expect(real!.cli(["n4", "remote", "resume"])).toContain("Remote access: on");
    const fromCli = JSON.parse(real!.cli(["n4", "pair", "--json"])) as { code: string };
    expect(decodePairingCode(fromCli.code)).toBeDefined();
  });
});
