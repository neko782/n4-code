// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off globalFetch:off - Standalone check against the deployed directory, outside any Effect runtime.
/**
 * Proves the deployed n4-meet end to end: a real N4 server in a throwaway home announces to it, a
 * device that cannot find the server on the LAN pairs and then connects through the addresses it
 * looked up there. Run: `node packages/n4-gateway/scripts/live-meet.ts [meetUrl]`.
 */
import { hexToBytes } from "@noble/hashes/utils.js";
import { N4_BRAND } from "@t3tools/n4-build";

import { meetId, meetLocator, meetLookup } from "../src/meet.ts";
import { startRemoteProxy, pairRemote } from "../src/node/remote.ts";
import { decodePairingCode } from "../src/pairing.ts";
import { freePort, startRealServer } from "../src/realServer.testkit.ts";
import type { DiscoverySecret } from "../src/discovery.ts";

const meetUrl = process.argv[2] ?? N4_BRAND.meetUrl;
if (!meetUrl) throw new Error("No n4-meet URL: pass one or set meetUrl in brand.ts.");

async function until(what: string, check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const recorded = (subject: DiscoverySecret, present = true) =>
  until(`${subject.kind} record ${present ? "to appear" : "to go"}`, async () => {
    const urls = await meetLookup(meetUrl, subject);
    return urls.length > 0 === present;
  });

const real = await startRealServer({
  env: ({ gatewayPort }) => ({
    N4_MEET_URL: meetUrl,
    N4_PUBLIC_URL: `ws://127.0.0.1:${gatewayPort}`,
  }),
});
try {
  const owner = real.issueToken();
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${real.serverPort}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return (await response.json()) as any;
  };
  const lookup = meetLocator(meetUrl)!;
  const silentLan = await freePort();

  const issued = await api("/api/n4/pairing", {});
  const pairing = { kind: "pairing", secret: decodePairingCode(issued.code)! } as const;
  await recorded(pairing);
  console.log(`pairing record ${meetId(pairing)} is on ${meetUrl}`);

  const pairingDone = pairRemote({
    code: issued.code,
    name: "live-meet check",
    discoveryPort: silentLan,
    lookup,
  });
  const allowed = until("the pairing request", async () => {
    const [request] = (await api("/api/n4/pairing/requests")).requests;
    if (request) await api("/api/n4/pairing/answer", { id: request.id, allow: true });
    return request !== undefined;
  });
  const [{ response: paired, gatewayUrl }] = await Promise.all([pairingDone, allowed]);
  console.log(`paired as ${paired.deviceId} through ${gatewayUrl}`);

  const directory = { kind: "directory", secret: hexToBytes(paired.directoryKey) } as const;
  await recorded(directory);
  const proxy = await startRemoteProxy({
    remote: { ...paired, gatewayUrl: "ws://127.0.0.1:1", port: 0 },
    discoveryPort: silentLan,
    lookup,
    onMoved: (url) => console.log(`looked up the gateway at ${url}`),
  });
  try {
    const session = await fetch(`${proxy.origin}/api/auth/session`);
    if (session.status !== 200) throw new Error(`session through the proxy: ${session.status}`);
    console.log("connected through the looked-up gateway: /api/auth/session 200");
  } finally {
    await proxy.close();
  }

  // Leave nothing behind: pausing withdraws the directory record.
  await api("/api/n4/remote", { paused: true });
  await recorded(directory, false);
  console.log("withdrew the directory record");
} finally {
  await real.close();
}
