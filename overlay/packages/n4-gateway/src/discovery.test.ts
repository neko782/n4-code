// @effect-diagnostics nodeBuiltinImport:off - Replays discovery replies over real UDP sockets.
import * as NodeDgram from "node:dgram";

import { randomBytes } from "@noble/hashes/utils.js";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  DISCOVERY_NONCE_LEN,
  discoveryLookupId,
  encodeDiscoveryReply,
  encodeDiscoveryRequest,
  parseDiscoveryReply,
  parseDiscoveryRequest,
  type DiscoverySecret,
} from "./discovery.ts";
import { discoverOnLan, startDiscoveryResponder } from "./node/discovery.ts";

const subject: DiscoverySecret = { kind: "directory", secret: new Uint8Array(32).fill(7) };

describe("discovery replies", () => {
  it("open only for the request they answer", () => {
    const asked = randomBytes(DISCOVERY_NONCE_LEN);
    const request = parseDiscoveryRequest(encodeDiscoveryRequest(subject, asked));
    expect(request?.lookupId).toBe(discoveryLookupId(subject));
    expect(request?.requestNonce).toEqual(asked);

    const reply = encodeDiscoveryReply(subject, asked, 4774);
    expect(parseDiscoveryReply(subject, asked, reply)).toBe(4774);
    // The same reply replayed to a later lookup doesn't verify.
    expect(parseDiscoveryReply(subject, randomBytes(DISCOVERY_NONCE_LEN), reply)).toBeUndefined();
  });

  it("ignores the previous version's messages", () => {
    const old = new Uint8Array(20);
    old.set(new TextEncoder().encode("N4D1"));
    expect(parseDiscoveryRequest(old)).toBeUndefined();
    expect(parseDiscoveryRequest(new Uint8Array(36))).toBeUndefined();
    expect(() => encodeDiscoveryRequest(subject, new Uint8Array(8))).toThrow(RangeError);
  });
});

describe("discoverOnLan", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  const bind = async () => {
    const socket = NodeDgram.createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => socket.close(() => resolve())));
    return socket;
  };

  it("finds a live responder", async () => {
    const probe = await bind();
    const port = probe.address().port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    cleanups.pop();
    const responder = await startDiscoveryResponder({
      host: "127.0.0.1",
      port,
      gatewayPort: 4774,
      resolve: (lookupId) => (lookupId === discoveryLookupId(subject) ? subject : undefined),
    });
    cleanups.push(responder.close);
    expect(await discoverOnLan(subject, { targets: ["127.0.0.1"], port })).toEqual({
      host: "127.0.0.1",
      port: 4774,
    });
  });

  it("rejects a recorded reply replayed to a new lookup", async () => {
    // An attacker recorded an authentic reply to an earlier lookup and answers every new one with it.
    const recorded = encodeDiscoveryReply(subject, randomBytes(DISCOVERY_NONCE_LEN), 6666);
    const attacker = await bind();
    attacker.on("message", (message, remote) => {
      if (parseDiscoveryRequest(message)) attacker.send(recorded, remote.port, remote.address);
    });
    const found = await discoverOnLan(subject, {
      targets: ["127.0.0.1"],
      port: attacker.address().port,
      timeoutMs: 300,
    });
    expect(found).toBeUndefined();
  });
});
