// @effect-diagnostics nodeBuiltinImport:off - Runs inside Electron, spawned by electron.test.ts.
/**
 * Proves the addon's OpenSSL lives beside Electron's BoringSSL without either seeing the other:
 * an N4 handshake through the addon, then Electron's own https (BoringSSL) still works.
 * Prints one JSON line. Run as Electron-as-Node (the desktop backend) or as the main process.
 */
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";

import { acceptTls, connectTls } from "./connection.ts";
import type { TlsInfo } from "./engine.ts";
import { defaultNodeBackend } from "./node.ts";

const fixtures = NodePath.join(import.meta.dirname, "fixtures");
const psk = new Uint8Array(32).fill(9);

async function n4Handshake(): Promise<{ client: TlsInfo; server: TlsInfo; echoed: string }> {
  const backend = defaultNodeBackend();
  const server = acceptTls({
    backend,
    carrier: {
      send: (bytes) => queueMicrotask(() => client.receive(bytes)),
      close: () => undefined,
    },
    lookup: (identity) => (identity === "electron" ? psk : undefined),
  });
  const client = connectTls({
    backend,
    carrier: {
      send: (bytes) => queueMicrotask(() => server.receive(bytes)),
      close: () => undefined,
    },
    identity: "electron",
    psk,
  });
  server.onData = (bytes) => server.write(bytes);
  const echoed = new Promise<string>((resolve) => {
    client.onData = (bytes) => resolve(new TextDecoder().decode(bytes));
  });
  const [clientInfo, serverInfo] = await Promise.all([client.secure, server.secure]);
  client.write(new TextEncoder().encode("through the addon"));
  return { client: clientInfo, server: serverInfo, echoed: await echoed };
}

async function electronHttps(): Promise<string> {
  const cert = NodeFS.readFileSync(NodePath.join(fixtures, "cert.pem"));
  const server = NodeHttps.createServer(
    { cert, key: NodeFS.readFileSync(NodePath.join(fixtures, "key.pem")) },
    (_request, response) => response.end("https ok"),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    return await new Promise<string>((resolve, reject) => {
      NodeHttps.get({ host: "127.0.0.1", port, ca: cert, servername: "localhost" }, (response) => {
        let body = "";
        response.on("data", (chunk: Buffer) => (body += chunk.toString()));
        response.on("end", () => resolve(body));
      }).on("error", reject);
    });
  } finally {
    server.close();
  }
}

export async function runHarness(): Promise<string> {
  try {
    const before = await electronHttps();
    const n4 = await n4Handshake();
    const after = await electronHttps();
    return JSON.stringify({
      ok: true,
      electron: process.versions.electron,
      runtimeOpenssl: process.versions.openssl,
      backend: defaultNodeBackend().name,
      n4,
      before,
      after,
    });
  } catch (error) {
    return JSON.stringify({ ok: false, error: String(error) });
  }
}
