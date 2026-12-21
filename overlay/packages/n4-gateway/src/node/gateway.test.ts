// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Exercises real loopback sockets end to end.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { backends } from "@t3tools/n4-tls/testkit";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WebSocket, WebSocketServer } from "ws";

import type { CarrierSocket } from "../mux.ts";
import { createProxySessions } from "../proxyCore.ts";
import { startClientProxy, type RunningClientProxy } from "./clientProxy.ts";
import { startGateway, type RunningGateway } from "./gateway.ts";
import { probeGateway } from "./probe.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startUpstream() {
  const server = NodeHttp.createServer((request, response) => {
    if (request.url === "/echo") {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      request.pipe(response);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ host: request.headers.host, url: request.url }));
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) =>
    socket.on("message", (data, isBinary) => socket.send(data, { binary: isBinary })),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as NodeNet.AddressInfo;
  cleanups.push(
    () =>
      new Promise((resolve) => {
        for (const client of wss.clients) client.terminate();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return address.port;
}

const DEVICE_ID = "0b6f3c9e-5a7d-4e21-9c3b-2f8a1d4e6b70";
type Backend = ReturnType<typeof backends>[number];
// With the addon built, each side runs it against node:tls on the other.
const pairs: ReadonlyArray<readonly [server: Backend, client: Backend]> =
  backends().length > 1
    ? [
        [backends()[1]!, backends()[0]!],
        [backends()[0]!, backends()[1]!],
      ]
    : [[backends()[0]!, backends()[0]!]];

describe.each(
  pairs.map(([server, client]) => ({
    serverBackend: server,
    clientBackend: client,
    names: `${server.name} ← ${client.name}`,
  })),
)("gateway ← client proxy: $names", ({ serverBackend, clientBackend }) => {
  async function setup(
    options: { readonly allow?: boolean; readonly firstMessageMs?: number } = {},
  ) {
    const upstreamPort = await startUpstream();
    const psk = new Uint8Array(32).fill(3);
    const confirmed: string[] = [];
    const notices: unknown[] = [];
    const gateway: RunningGateway = await startGateway({
      host: "127.0.0.1",
      port: 0,
      upstreamPort,
      backend: serverBackend,
      firstMessageMs: options.firstMessageMs,
      authorize: (identity) =>
        options.allow !== false && identity === DEVICE_ID
          ? { psk, onConfirmed: () => confirmed.push(identity) }
          : undefined,
    });
    cleanups.push(gateway.close);
    const proxy: RunningClientProxy = await startClientProxy({
      url: `ws://127.0.0.1:${gateway.port}/`,
      backend: clientBackend,
      identity: DEVICE_ID,
      psk,
      onControl: (message) => notices.push(message),
    });
    cleanups.push(proxy.close);
    return { gateway, proxy, confirmed, notices };
  }

  function openWebSocket(url: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
    });
  }

  describe("coming back to the app", () => {
    /** A loopback proxy like the phone's, reaching the gateway through a path that can go dead. */
    async function phone() {
      const { gateway } = await setup();
      const path: Array<{ dead: boolean }> = [];
      const relay = NodeNet.createServer((near) => {
        const link = { dead: false };
        path.push(link);
        const far = NodeNet.connect(gateway.port, "127.0.0.1");
        near.on("data", (bytes) => link.dead || far.write(bytes));
        far.on("data", (bytes) => link.dead || near.write(bytes));
        for (const [socket, other] of [
          [near, far],
          [far, near],
        ] as const) {
          socket.on("error", () => undefined);
          socket.on("close", () => other.destroy());
        }
      });
      await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
      const sessions = createProxySessions({
        url: `ws://127.0.0.1:${(relay.address() as NodeNet.AddressInfo).port}/`,
        backend: clientBackend,
        identity: DEVICE_ID,
        psk: new Uint8Array(32).fill(3),
        createSocket: (url) => new WebSocket(url) as unknown as CarrierSocket,
      });
      const server = NodeNet.createServer({ allowHalfOpen: true }, sessions.attach);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      cleanups.push(async () => {
        sessions.reset("test over");
        server.close();
        relay.close();
      });
      const { port } = server.address() as NodeNet.AddressInfo;
      return { sessions, path, port };
    }

    it("keeps a live connection open", async () => {
      const { sessions, path, port } = await phone();
      const socket = await openWebSocket(`ws://127.0.0.1:${port}/`);
      sessions.check();
      const response = await fetch(`http://127.0.0.1:${port}/during`);
      expect(await response.json()).toMatchObject({ url: "/during" });
      const echoed = new Promise((resolve) => socket.once("message", (data) => resolve(`${data}`)));
      socket.send("still here");
      expect(await echoed).toBe("still here");
      expect(path).toHaveLength(1);
      socket.close();
    });

    it("replaces a connection that died without a word", async () => {
      const { sessions, path, port } = await phone();
      const socket = await openWebSocket(`ws://127.0.0.1:${port}/`);
      const dropped = new Promise((resolve) => socket.once("close", resolve));
      socket.on("error", () => undefined);
      path[0]!.dead = true;
      sessions.check();
      const response = await fetch(`http://127.0.0.1:${port}/during`);
      expect(await response.json()).toMatchObject({ url: "/during" });
      await dropped;
      expect(path).toHaveLength(2);
    });
  });

  describe("finding a moved gateway", () => {
    /** Accepts connections and never says a word, like an address on a network left behind. */
    async function silent(): Promise<number> {
      const held = new Set<NodeNet.Socket>();
      const server = NodeNet.createServer((socket) => {
        held.add(socket);
        socket.on("error", () => undefined);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      cleanups.push(
        () =>
          new Promise((resolve) => {
            for (const socket of held) socket.destroy();
            server.close(() => resolve());
          }),
      );
      return (server.address() as NodeNet.AddressInfo).port;
    }

    it.each(["refuses", "never answers"])(
      "uses whichever listed address works when the saved one %s",
      async (how) => {
        const { gateway } = await setup();
        const dead = await silent();
        const live = `ws://127.0.0.1:${gateway.port}/`;
        const relocated: string[] = [];
        const proxy = await startClientProxy({
          url: how === "refuses" ? "ws://127.0.0.1:1/" : `ws://127.0.0.1:${dead}/`,
          backend: clientBackend,
          identity: DEVICE_ID,
          psk: new Uint8Array(32).fill(3),
          // A tunnel hostname that doesn't work yet, listed before the LAN address that does.
          relocate: async () => ["ws://127.0.0.1:2/", `ws://127.0.0.1:${dead}/x`, live],
          onRelocated: (url) => relocated.push(url),
        });
        cleanups.push(proxy.close);
        const response = await fetch(`${proxy.origin}/found`);
        expect(await response.json()).toMatchObject({ url: "/found" });
        expect(relocated).toEqual([live]);
        expect(gateway.connectedDevices()).toEqual([DEVICE_ID]);
      },
    );
  });

  describe("forwarding", () => {
    it("forwards HTTP with the app's Host header untouched", async () => {
      const { gateway, proxy, confirmed } = await setup();
      const response = await fetch(`${proxy.origin}/hello?x=1`);
      expect(await response.json()).toEqual({ host: `127.0.0.1:${proxy.port}`, url: "/hello?x=1" });
      expect(confirmed).toEqual([DEVICE_ID]);
      expect(gateway.connectedDevices()).toEqual([DEVICE_ID]);
    });

    it("streams large bodies both ways under flow control", async () => {
      const { proxy } = await setup();
      const body = new Uint8Array(5 * 1024 * 1024).map((_, index) => index % 251);
      const response = await fetch(`${proxy.origin}/echo`, { method: "POST", body });
      expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(body))).toBe(true);
    });

    it("carries concurrent requests in one session", async () => {
      const { proxy } = await setup();
      const results = await Promise.all(
        Array.from({ length: 24 }, (_, index) =>
          fetch(`${proxy.origin}/n/${index}`).then((response) => response.json()),
        ),
      );
      expect(results.map((result) => result.url)).toEqual(
        Array.from({ length: 24 }, (_, index) => `/n/${index}`),
      );
    });

    it("upgrades WebSockets through the tunnel", async () => {
      const { proxy } = await setup();
      const socket = await openWebSocket(`ws://127.0.0.1:${proxy.port}/ws`);
      const reply = new Promise<string>((resolve) =>
        socket.once("message", (data) => resolve(String(data))),
      );
      socket.send("through tls");
      expect(await reply).toBe("through tls");
      socket.close();
    });

    it("drops a device that is not on the allowlist", async () => {
      const { proxy } = await setup({ allow: false });
      await expect(fetch(`${proxy.origin}/`)).rejects.toThrow();
    });

    it("closes live sessions on revocation", async () => {
      const { gateway, proxy } = await setup();
      const socket = await openWebSocket(`ws://127.0.0.1:${proxy.port}/ws`);
      const closed = new Promise((resolve) => socket.once("close", resolve));
      expect(gateway.closeSessions((id) => id === DEVICE_ID)).toBe(1);
      await closed;
    });

    it("delivers gateway notices to the client", async () => {
      const { gateway, proxy, notices } = await setup();
      const socket = await openWebSocket(`ws://127.0.0.1:${proxy.port}/ws`);
      const echoed = new Promise((resolve) => socket.once("message", resolve));
      gateway.broadcast({ directoryKey: "ab".repeat(32) });
      // The notice goes out before the echo on the same TLS stream, so it has arrived by then.
      socket.send("after the notice");
      await echoed;
      expect(notices).toEqual([{ directoryKey: "ab".repeat(32) }]);
      socket.close();
    });

    it("drops a connection that sends no ClientHello", async () => {
      const { gateway, proxy } = await setup({ firstMessageMs: 100 });
      const idle = await openWebSocket(`ws://127.0.0.1:${gateway.port}/`);
      await new Promise((resolve) => idle.once("close", resolve));
      expect((await fetch(`${proxy.origin}/after`)).status).toBe(200);
    });

    it("lets a device in past a wall of idle handshakes", async () => {
      const { gateway, proxy } = await setup();
      const idle = await Promise.all(
        Array.from({ length: 70 }, () => openWebSocket(`ws://127.0.0.1:${gateway.port}/`)),
      );
      cleanups.push(async () => {
        for (const socket of idle) socket.terminate();
      });
      expect((await fetch(`${proxy.origin}/through`)).status).toBe(200);
      expect(idle.filter((socket) => socket.readyState !== WebSocket.OPEN).length).toBeGreaterThan(
        0,
      );
    });

    it("answers a probe, which a relay without the gateway behind it does not", async () => {
      const { gateway } = await setup();
      const { signal } = new AbortController();
      // `.invalid` never resolves: the probe dials the given host instead.
      const connectHost = "127.0.0.1";
      const url = (port: number) => `ws://new-tunnel.invalid:${port}`;
      expect(await probeGateway(url(gateway.port), { connectHost, signal })).toBe(true);
      const edge = NodeHttp.createServer((_request, response) => response.writeHead(530).end());
      await new Promise<void>((resolve) => edge.listen(0, "127.0.0.1", resolve));
      cleanups.push(async () => void edge.close());
      const { port } = edge.address() as NodeNet.AddressInfo;
      expect(await probeGateway(url(port), { connectHost, signal })).toBe(false);
    });

    it("answers plain HTTP to the public port with nothing", async () => {
      const { gateway } = await setup();
      const received = await new Promise<string>((resolve) => {
        const socket = NodeNet.connect(gateway.port, "127.0.0.1", () =>
          socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"),
        );
        let data = "";
        socket.on("data", (chunk) => (data += String(chunk)));
        socket.on("close", () => resolve(data));
      });
      expect(received).toBe("");
    });
  });
});
