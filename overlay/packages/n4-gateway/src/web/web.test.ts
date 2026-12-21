// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - A real gateway and server, with the browser side run in Node.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";

import { nodeTlsBackend } from "@t3tools/n4-tls/node";
import { clientBackends } from "@t3tools/n4-tls/testkit";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { WebSocket, WebSocketServer } from "ws";

import type { CarrierSocket } from "../mux.ts";
import { startGateway, type RunningGateway } from "../node/gateway.ts";
import { bytesToHex, deviceFingerprint } from "../pairing.ts";
import type { SavedRemote } from "../remote.ts";
import { ByteReader } from "./byteReader.ts";
import { readResponseHead } from "./http.ts";
import {
  createWebRemotes,
  reachableFromPage,
  type RemoteStore,
  webRemoteDeviceId,
  webRemoteOrigin,
} from "./remotes.ts";

const DEVICE_ID = "0b6f3c9e-5a7d-4e21-9c3b-2f8a1d4e6b70";
const PSK = new Uint8Array(32).fill(3);
const ORIGIN = webRemoteOrigin(DEVICE_ID);
const WS_ORIGIN = ORIGIN.replace("https:", "wss:");

function memoryStore(remotes: ReadonlyArray<SavedRemote>): RemoteStore {
  const saved = new Map(remotes.map((remote) => [remote.deviceId, remote]));
  return {
    all: async () => [...saved.values()],
    get: async (deviceId) => saved.get(deviceId),
    put: async (remote) => void saved.set(remote.deviceId, remote),
    delete: async (deviceId) => void saved.delete(deviceId),
  };
}

describe("web remotes", () => {
  it("name servers by addresses that can't exist", () => {
    expect(webRemoteDeviceId(`${ORIGIN}/api?x=1`)).toBe(DEVICE_ID);
    expect(webRemoteDeviceId("https://example.com/")).toBeUndefined();
    expect(webRemoteDeviceId("/relative")).toBeUndefined();
  });

  it("only try addresses a page may open", () => {
    expect(reachableFromPage("wss://x.trycloudflare.com/", true)).toBe(true);
    expect(reachableFromPage("ws://192.168.1.4:3774/", true)).toBe(false);
    expect(reachableFromPage("ws://192.168.1.4:3774/", false)).toBe(true);
    expect(reachableFromPage("ws://127.0.0.1:3774/", true)).toBe(true);
  });
});

describe("HTTP responses", () => {
  const head = (text: string, step = text.length) => {
    const bytes = new TextEncoder().encode(text);
    return readResponseHead(
      new ByteReader(
        new ReadableStream({
          start(controller) {
            for (let at = 0; at < bytes.length; at += step) {
              controller.enqueue(bytes.slice(at, at + step));
            }
            controller.close();
          },
        }),
      ),
    );
  };

  it("parse the same however they are split, past informational ones", async () => {
    const text = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nA: 1\r\na:  2\r\n\r\n";
    for (const step of [1, 7, text.length]) {
      const parsed = await head(text, step);
      expect(parsed.status).toBe(200);
      expect(parsed.headers.get("a")).toBe("1, 2");
    }
  });

  it("are refused when malformed or cut short", async () => {
    await expect(head("SSH-2.0-OpenSSH\r\n\r\n")).rejects.toThrow(/malformed/);
    await expect(head("HTTP/1.1 200 OK\r\nno colon\r\n\r\n")).rejects.toThrow(/malformed/);
    await expect(head("HTTP/1.1 200 OK\r\nA: 1\r\n")).rejects.toThrow(/closed/);
  });
});

describe.each(clientBackends())("web app over a gateway: $name client", (backend) => {
  const upstreamHeaders: NodeHttp.IncomingHttpHeaders[] = [];
  const closes: Array<{ readonly code: number; readonly reason: string }> = [];
  let aborted = 0;
  let gateway: RunningGateway;
  let upstream: NodeHttp.Server;
  let wss: WebSocketServer;
  let web: ReturnType<typeof createWebRemotes>;

  beforeAll(async () => {
    upstream = NodeHttp.createServer((request, response) => {
      upstreamHeaders.push(request.headers);
      const url = new URL(request.url!, "http://x");
      switch (url.pathname) {
        case "/echo":
          response.writeHead(200, { "content-type": "application/octet-stream" });
          request.pipe(response);
          return;
        case "/gzip":
          response.writeHead(200, { "content-encoding": "gzip" });
          response.end(NodeZlib.gzipSync("squeezed ".repeat(1000)));
          return;
        case "/empty":
          response.writeHead(204).end();
          return;
        case "/cut":
          response.writeHead(200, { "content-length": "100" });
          response.write("short");
          setTimeout(() => response.destroy(), 20);
          return;
        case "/endless":
          response.on("close", () => aborted++);
          response.writeHead(200);
          response.write("first");
          return;
        default:
          response.writeHead(404, { "content-type": "application/json", "x-kept": "yes" });
          response.end(JSON.stringify({ url: request.url, method: request.method }));
      }
    });
    wss = new WebSocketServer({ noServer: true });
    upstream.on("upgrade", (request, socket, headPart) => {
      if (request.url !== "/ws?t=1") return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      wss.handleUpgrade(request, socket, headPart, (ws) => {
        ws.on("close", (code, reason) => closes.push({ code, reason: String(reason) }));
        ws.on("message", (data, isBinary) => {
          if (String(data) === "fragments") {
            ws.send("one ", { fin: false });
            ws.ping();
            ws.send("two", { fin: true });
          } else if (String(data) === "bye") ws.close(4001, "done");
          else ws.send(data, { binary: isBinary });
        });
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    gateway = await startGateway({
      host: "127.0.0.1",
      port: 0,
      upstreamPort: (upstream.address() as NodeNet.AddressInfo).port,
      backend: nodeTlsBackend,
      authorize: (identity) => (identity === DEVICE_ID ? { psk: PSK } : undefined),
    });
    web = createWebRemotes({
      store: memoryStore([
        {
          deviceId: DEVICE_ID,
          serverName: "test",
          psk: bytesToHex(PSK),
          directoryKey: "00".repeat(32),
          gatewayUrl: `ws://127.0.0.1:${gateway.port}/`,
          port: 0,
        },
      ]),
      loadBackend: async () => backend,
      createSocket: (url) => new WebSocket(url) as unknown as CarrierSocket,
      locate: undefined,
      securePage: true,
      deviceName: "test",
    });
  });
  afterAll(async () => {
    for (const client of wss.clients) client.terminate();
    await gateway.close();
    upstream.closeAllConnections();
    upstream.close();
  });

  const get = (path: string, init?: RequestInit) => web.fetch(new Request(ORIGIN + path, init));

  it("passes requests and responses through, under the page's own address", async () => {
    const response = await get("/a%20b?q=%C3%A9", { headers: { authorization: "Bearer t" } });
    expect(response.status).toBe(404);
    expect(response.headers.get("x-kept")).toBe("yes");
    expect(await response.json()).toEqual({ url: "/a%20b?q=%C3%A9", method: "GET" });
    const sent = upstreamHeaders.at(-1)!;
    expect(sent.authorization).toBe("Bearer t");
    expect(sent.host).toBe(new URL(ORIGIN).host);
    expect(sent["x-forwarded-proto"]).toBe("https");
  });

  it("carries large bodies both ways", async () => {
    const bytes = crypto.getRandomValues(new Uint8Array(60_000));
    const body = new Blob(Array.from({ length: 50 }, () => bytes));
    const response = await get("/echo", { method: "POST", body });
    const echoed = new Uint8Array(await response.arrayBuffer());
    expect(echoed.length).toBe(3_000_000);
    expect(echoed.slice(2_940_000)).toEqual(bytes);
  });

  it("decodes gzip, but asks for ranges unencoded", async () => {
    expect(await (await get("/gzip")).text()).toBe("squeezed ".repeat(1000));
    await get("/missing", { headers: { range: "bytes=0-1" } });
    expect(upstreamHeaders.at(-1)).toMatchObject({ range: "bytes=0-1" });
    expect(upstreamHeaders.at(-1)!["accept-encoding"]).toBeUndefined();
  });

  it("answers without a body where there is none", async () => {
    expect((await get("/empty")).status).toBe(204);
    expect(await (await get("/x", { method: "HEAD" })).text()).toBe("");
  });

  it("reports a cut-off body and drops an aborted request", async () => {
    await expect((await get("/cut")).text()).rejects.toThrow();
    const controller = new AbortController();
    const response = await get("/endless", { signal: controller.signal });
    controller.abort();
    await expect(response.text()).rejects.toThrow(/abort/i);
    await expect.poll(() => aborted).toBe(1);
  });

  it("queues more requests than one session has streams", async () => {
    const statuses = await Promise.all(
      Array.from({ length: 300 }, async (_, index) => {
        const response = await get(`/n${index}`);
        await response.text();
        return response.status;
      }),
    );
    expect(statuses.every((status) => status === 404)).toBe(true);
  });

  it("refuses a server this browser is not paired with", async () => {
    await expect(web.fetch(new Request(`${webRemoteOrigin("stranger")}/`))).rejects.toThrow();
    await expect(web.fetch(new Request("https://example.com/"))).rejects.toThrow(/address/);
  });

  const connect = async () => {
    const socket = web.webSocket(`${WS_ORIGIN}/ws?t=1`);
    socket.binaryType = "arraybuffer";
    const messages: unknown[] = [];
    socket.addEventListener("message", (event) => messages.push((event as MessageEvent).data));
    const closed = new Promise<CloseEvent>((resolve) => {
      socket.onclose = resolve;
    });
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    return { socket, messages, closed };
  };

  it("speaks WebSocket: text, binary, large and fragmented messages", async () => {
    const { socket, messages, closed } = await connect();
    const large = crypto.getRandomValues(new Uint8Array(65_536));
    socket.send("héllo");
    socket.send(large);
    socket.send(new Blob(["x".repeat(200)]));
    socket.send("fragments");
    await expect.poll(() => messages.length).toBe(4);
    expect(messages[0]).toBe("héllo");
    expect(new Uint8Array(messages[1] as ArrayBuffer)).toEqual(large);
    expect((messages[2] as ArrayBuffer).byteLength).toBe(200);
    expect(messages[3]).toBe("one two");
    expect(socket.bufferedAmount).toBe(0);
    socket.close(4000, "leaving");
    expect(await closed).toMatchObject({ code: 4000, wasClean: true });
    await expect.poll(() => closes.at(-1)).toEqual({ code: 4000, reason: "leaving" });
  });

  it("reports the server's close, a refusal and a lost session", async () => {
    const { socket, closed } = await connect();
    socket.send("bye");
    expect(await closed).toMatchObject({ code: 4001, reason: "done", wasClean: true });

    const refused = web.webSocket(`${WS_ORIGIN}/elsewhere`);
    const events: string[] = [];
    refused.addEventListener("error", () => events.push("error"));
    refused.addEventListener("close", () => events.push("close"));
    await expect.poll(() => events).toEqual(["error", "close"]);

    const lost = await connect();
    gateway.closeSessions(() => true);
    expect(await lost.closed).toMatchObject({ code: 1006, wasClean: false });
    // The next request opens a new session.
    expect((await get("/again")).status).toBe(404);
  });

  it("knows its own fingerprint and forgets a server", async () => {
    expect(await web.bridge.identityFingerprint(ORIGIN)).toBe(deviceFingerprint(DEVICE_ID, PSK));
    await web.bridge.forgetServer(ORIGIN);
    expect(await web.bridge.identityFingerprint(ORIGIN)).toBeNull();
    await expect(get("/")).rejects.toThrow();
  });
});
