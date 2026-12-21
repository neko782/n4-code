// The hosted web app's service worker. It hands requests for a paired server's stand-in address
// (https://<device id>.n4.invalid) to a page, which sends them through that server's TLS channel.
// Everything else goes to the network untouched; nothing is cached.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  if (new URL(event.request.url).hostname.endsWith(".n4.invalid")) {
    event.respondWith(throughPage(event));
  }
});

async function throughPage(event) {
  const { request } = event;
  const asking = event.clientId ? await self.clients.get(event.clientId) : undefined;
  const page =
    asking?.type === "window" ? asking : (await self.clients.matchAll({ type: "window" }))[0];
  if (!page) return Response.error();
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body = hasBody ? await request.blob() : null;

  const { port1: port, port2 } = new MessageChannel();
  const waiting = [];
  port.onmessage = ({ data }) => waiting.shift()?.(data);
  const next = () => new Promise((resolve) => waiting.push(resolve));
  const cancel = () => {
    port.postMessage("cancel");
    port.close();
  };

  const answer = next();
  request.signal.addEventListener("abort", cancel, { once: true });
  page.postMessage(
    {
      type: "n4-fetch",
      url: request.url,
      method: request.method,
      headers: [...request.headers],
      body,
    },
    [port2],
  );
  const head = await answer;
  if (head.error !== undefined) return Response.error();
  const stream = head.hasBody
    ? new ReadableStream(
        {
          async pull(controller) {
            const chunk = next();
            port.postMessage("pull");
            const { chunk: bytes, error, done } = await chunk;
            if (error !== undefined) controller.error(new TypeError(error));
            else if (done) controller.close();
            else controller.enqueue(bytes);
          },
          cancel,
        },
        { highWaterMark: 0 },
      )
    : null;
  return new Response(stream, {
    status: head.status,
    statusText: head.statusText,
    headers: head.headers,
  });
}
