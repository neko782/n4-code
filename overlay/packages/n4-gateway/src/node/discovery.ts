// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Node UDP adapter for LAN discovery.
import * as NodeDgram from "node:dgram";
import * as NodeOS from "node:os";

import { randomBytes } from "@noble/hashes/utils.js";

import {
  DISCOVERY_NONCE_LEN,
  encodeDiscoveryReply,
  encodeDiscoveryRequest,
  N4_DISCOVERY_PORT,
  parseDiscoveryReply,
  parseDiscoveryRequest,
  type DiscoverySecret,
} from "../discovery.ts";

export interface DiscoveryResponderOptions {
  readonly host: string;
  readonly port: number;
  readonly gatewayPort: number;
  /** The secret a lookup id names, or undefined to stay silent. */
  readonly resolve: (lookupId: string) => DiscoverySecret | undefined;
}

export async function startDiscoveryResponder(
  options: DiscoveryResponderOptions,
): Promise<{ readonly close: () => Promise<void> }> {
  const socket = NodeDgram.createSocket({ type: "udp4", reuseAddr: true });
  socket.on("message", (message, remote) => {
    const request = parseDiscoveryRequest(message);
    const subject = request === undefined ? undefined : options.resolve(request.lookupId);
    if (!subject || !request) return;
    socket.send(
      encodeDiscoveryReply(subject, request.requestNonce, options.gatewayPort),
      remote.port,
      remote.address,
    );
  });
  socket.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(options.port, options.host, () => {
      socket.off("error", reject);
      resolve();
    });
  });
  return { close: () => new Promise((resolve) => socket.close(() => resolve())) };
}

export interface DiscoveredGateway {
  readonly host: string;
  readonly port: number;
}

/** The directed broadcast address of every IPv4 LAN this machine is on, plus the limited one. */
function broadcastTargets(): string[] {
  const targets = new Set(["255.255.255.255"]);
  for (const addresses of Object.values(NodeOS.networkInterfaces())) {
    for (const entry of addresses ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const address = entry.address.split(".").map(Number);
      const mask = entry.netmask.split(".").map(Number);
      targets.add(address.map((part, index) => (part | (~mask[index]! & 0xff)) & 0xff).join("."));
    }
  }
  return [...targets];
}

/** Broadcasts a lookup on the LAN and resolves with the first authentic answer, if any. */
export async function discoverOnLan(
  subject: DiscoverySecret,
  options: {
    readonly timeoutMs?: number | undefined;
    readonly targets?: ReadonlyArray<string> | undefined;
    readonly port?: number | undefined;
  } = {},
): Promise<DiscoveredGateway | undefined> {
  const socket = NodeDgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, resolve));
  socket.setBroadcast(true);
  // Fresh per lookup: only a reply to this very request opens, so an old one can't be replayed.
  const requestNonce = randomBytes(DISCOVERY_NONCE_LEN);
  return new Promise((resolve) => {
    const finish = (found: DiscoveredGateway | undefined) => {
      clearTimeout(timer);
      socket.close();
      resolve(found);
    };
    const timer = setTimeout(() => finish(undefined), options.timeoutMs ?? 2_000);
    socket.on("message", (message, remote) => {
      const port = parseDiscoveryReply(subject, requestNonce, message);
      if (port !== undefined) finish({ host: remote.address, port });
    });
    socket.on("error", () => finish(undefined));
    const request = encodeDiscoveryRequest(subject, requestNonce);
    for (const target of options.targets ?? broadcastTargets()) {
      socket.send(request, options.port ?? N4_DISCOVERY_PORT, target);
    }
  });
}
