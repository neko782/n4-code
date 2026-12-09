// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off - Standalone benchmark script, outside any Effect runtime.
/**
 * Measures bulk throughput through the Noise gateway and the Node client proxy against plain
 * loopback TCP, both directions. Run: `node packages/n4-gateway/scripts/throughput.ts [MiB]`.
 */
import * as NodeNet from "node:net";

import { generateKeyPair } from "@t3tools/n4-noise";

import { startClientProxy } from "../src/node/clientProxy.ts";
import { startGateway } from "../src/node/gateway.ts";

const MIB = 1024 * 1024;
const total = Number(process.argv[2] ?? 256) * MIB;
const chunk = new Uint8Array(64 * 1024).fill(7);

/** Upstream that answers "u" (upload: swallow and ack) or "d" (download: send `total` bytes). */
const upstream = NodeNet.createServer((socket) => {
  socket.once("data", (first) => {
    if (first[0] === 0x64) {
      let sent = 0;
      const pump = () => {
        while (sent < total) {
          sent += chunk.length;
          if (!socket.write(chunk)) return void socket.once("drain", pump);
        }
        socket.end();
      };
      pump();
      return;
    }
    let received = first.length - 1;
    socket.on("data", (data) => {
      received += data.length;
      if (received >= total) socket.end("k");
    });
  });
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = (upstream.address() as NodeNet.AddressInfo).port;

const server = generateKeyPair();
const device = generateKeyPair();
const psk = crypto.getRandomValues(new Uint8Array(32));
const gateway = await startGateway({
  host: "127.0.0.1",
  port: 0,
  upstreamPort,
  staticKeyPair: server,
  authorize: () => ({ psk }),
});
const proxy = await startClientProxy({
  url: `ws://127.0.0.1:${gateway.port}/`,
  serverStaticKey: server.publicKey,
  staticKeyPair: device,
  psk,
});

const run = (port: number, mode: "u" | "d") =>
  new Promise<number>((resolve, reject) => {
    const started = performance.now();
    const socket = NodeNet.connect({ host: "127.0.0.1", port }, () => {
      socket.write(mode);
      if (mode === "u") {
        let sent = 0;
        const pump = () => {
          while (sent < total) {
            sent += chunk.length;
            if (!socket.write(chunk)) return void socket.once("drain", pump);
          }
        };
        pump();
      }
    });
    let received = 0;
    socket.on("data", (data) => {
      received += data.length;
    });
    socket.on("end", () => {
      if (mode === "d" && received < total) reject(new Error(`short read: ${received}`));
      resolve(total / MIB / ((performance.now() - started) / 1000));
      socket.end();
    });
    socket.on("error", reject);
  });

const rows: Array<[string, number]> = [];
for (const [label, port] of [
  ["loopback TCP", upstreamPort],
  ["N4 proxy → gateway", proxy.port],
] as const) {
  rows.push([`${label}, upload`, await run(port, "u")]);
  rows.push([`${label}, download`, await run(port, "d")]);
}
console.log(`${total / MIB} MiB per run, Node ${process.version}`);
for (const [label, rate] of rows) console.log(`${label.padEnd(32)} ${rate.toFixed(1)} MiB/s`);

await proxy.close();
await gateway.close();
upstream.close();
