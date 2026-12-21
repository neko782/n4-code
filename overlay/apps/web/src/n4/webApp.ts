import { isN4Build, N4_BRAND } from "@t3tools/n4-build";
import type { CarrierSocket } from "@t3tools/n4-gateway";
import { meetLocator } from "@t3tools/n4-gateway/meet";
import { createWebRemotes, webRemoteDeviceId, type WebRemotes } from "@t3tools/n4-gateway/web";
import { wasmBackend } from "@t3tools/n4-tls/wasm";

import { setWebN4Bridge } from "./bridge";
import { indexedDbRemoteStore } from "./remoteStore";

// In order: later names also appear in the user agents of earlier ones.
const BROWSERS = [
  ["Edge", /\bEdg/],
  ["Opera", /\bOPR\//],
  ["Firefox", /\b(?:Firefox|FxiOS)\//],
  ["Chrome", /\b(?:Chrome|CriOS)\//],
  ["Safari", /\bSafari\//],
] as const;
const SYSTEMS = [
  ["Android", /Android/],
  ["iPhone", /iPhone/],
  ["iPad", /iPad/],
  ["Windows", /Windows/],
  ["Mac", /Macintosh/],
  ["ChromeOS", /CrOS/],
  ["Linux", /Linux/],
] as const;

/** "Chrome on Linux", for the server's device list. */
export function browserDeviceName(userAgent: string): string {
  const browser = BROWSERS.find(([, pattern]) => pattern.test(userAgent))?.[0] ?? "Browser";
  const system = SYSTEMS.find(([, pattern]) => pattern.test(userAgent))?.[0];
  return system ? `${browser} on ${system}` : browser;
}

async function loadBackend() {
  const response = await fetch(`/n4tls.wasm?v=${encodeURIComponent(import.meta.env.APP_VERSION)}`);
  if (!response.ok) throw new Error(`n4tls.wasm: ${response.status}`);
  return wasmBackend(await response.arrayBuffer());
}

/** What n4-sw.js asks for: a request the browser itself made, such as an image's. */
interface WorkerRequest {
  readonly type: "n4-fetch";
  readonly url: string;
  readonly method: string;
  readonly headers: ReadonlyArray<[string, string]>;
  readonly body: Blob | null;
}

/** Answers one service worker request over `port`, sending each chunk only when asked for it. */
async function answerWorker(web: WebRemotes, request: WorkerRequest, port: MessagePort) {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  port.addEventListener("message", ({ data }) => {
    if (data === "cancel") {
      controller.abort();
      port.close();
      return;
    }
    void (reader?.read() ?? Promise.resolve({ done: true, value: undefined })).then(
      ({ done, value }) => {
        port.postMessage(done ? { done: true } : { chunk: value });
        if (done) port.close();
      },
      (cause: unknown) => {
        port.postMessage({ error: String(cause) });
        port.close();
      },
    );
  });
  port.start();
  try {
    const response = await web.fetch(
      new Request(request.url, {
        method: request.method,
        headers: request.headers as Array<[string, string]>,
        body: request.body,
        signal: controller.signal,
      }),
    );
    reader = response.body?.getReader();
    port.postMessage({
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
      hasBody: reader !== undefined,
    });
    if (!reader) port.close();
  } catch (cause) {
    port.postMessage({ error: String(cause) });
    port.close();
  }
}

/**
 * Sends everything the app addresses to a paired server through that server's TLS channel:
 * `fetch` and `WebSocket` here, and what the browser loads itself (images, uploads through
 * XMLHttpRequest) through the service worker.
 */
function startWebApp(): void {
  const web = createWebRemotes({
    store: indexedDbRemoteStore(),
    loadBackend,
    createSocket: (url) => new WebSocket(url) as unknown as CarrierSocket,
    locate: meetLocator(N4_BRAND.meetUrl),
    securePage: window.location.protocol === "https:",
    deviceName: browserDeviceName(navigator.userAgent),
  });
  setWebN4Bridge(web.bridge);

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return webRemoteDeviceId(url) === undefined
      ? nativeFetch(input, init)
      : web.fetch(new Request(input, init));
  };
  window.WebSocket = new Proxy(window.WebSocket, {
    construct: (native, args: ConstructorParameters<typeof WebSocket>, target) =>
      webRemoteDeviceId(String(args[0])) === undefined
        ? (Reflect.construct(native, args, target) as WebSocket)
        : web.webSocket(...args),
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") web.check();
  });
  window.addEventListener("online", web.check);

  const workers = navigator.serviceWorker as ServiceWorkerContainer | undefined;
  workers?.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
    const port = event.ports[0];
    if (event.data?.type === "n4-fetch" && port) void answerWorker(web, event.data, port);
  });
  workers?.startMessages();
  workers?.register("/n4-sw.js").catch((cause: unknown) => {
    console.warn("[n4] no service worker: images from servers won't load", cause);
  });
}

if (import.meta.env.VITE_HOSTED_APP_CHANNEL && isN4Build()) startWebApp();
