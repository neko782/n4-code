import { afterEach, expect, it, vi } from "vite-plus/test";

import { BrowserDocumentFrame } from "~/components/files/BrowserDocumentFrame";
import { DocumentFrame } from "./DocumentFrame";
import { render } from "../../test/render";

const FOLDER = "https://bb355b4c-3b6b-486c-9116-9d62c33a5823.n4.invalid/api/assets/token/";

afterEach(() => void vi.unstubAllGlobals());

function serve(files: Readonly<Record<string, readonly [type: string, body: string]>>) {
  const asked: string[] = [];
  const native = window.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes(".n4.invalid/")) return native(input, init);
    asked.push(url);
    const file = files[url.replace(FOLDER, "")];
    return file === undefined
      ? new Response(null, { status: 404 })
      : new Response(file[1], { headers: { "content-type": file[0] } });
  });
  return asked;
}

function reports() {
  const seen: Array<Record<string, unknown>> = [];
  const listen = (event: MessageEvent) => {
    if (event.data?.type === "report") seen.push({ ...event.data, origin: event.origin });
  };
  window.addEventListener("message", listen);
  return { seen, [Symbol.dispose]: () => window.removeEventListener("message", listen) };
}

it("shows a remote server's HTML file with the files beside it, away from the app's origin", async () => {
  const asked = serve({
    "page.html": [
      "text/html",
      `<!doctype html><html lang="fr"><head><link rel="stylesheet" href="css/site.css"></head>
      <body><p>Été</p><img src="dot.svg"><img src="../../secret">
      <script>window.inline = true</script><script src="app.js"></script></body></html>`,
    ],
    "css/site.css": ["text/css", `@import "more.css"; p { background: url(../dot.svg) }`],
    "css/more.css": ["text/css", "p { color: rgb(1, 2, 3) }"],
    "dot.svg": [
      "image/svg+xml",
      `<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"></svg>`,
    ],
    "app.js": [
      "text/javascript",
      `addEventListener("load", () => {
        const style = getComputedStyle(document.querySelector("p"));
        let storage = "open";
        try { localStorage.length } catch { storage = "blocked" }
        parent.postMessage({ type: "report", inline, storage, text: document.querySelector("p").textContent,
          lang: document.documentElement.lang, color: style.color, background: style.backgroundImage.slice(0, 24),
          image: document.querySelector("img").naturalWidth, mode: document.compatMode }, "*");
      })`,
    ],
  });
  using page = reports();
  await render(<BrowserDocumentFrame src={`${FOLDER}page.html`} title="Page" pdf={false} />);
  await vi.waitFor(() => expect(page.seen).toHaveLength(1), 5_000);
  expect(page.seen[0]).toMatchObject({
    origin: "null",
    storage: "blocked",
    inline: true,
    text: "Été",
    lang: "fr",
    color: "rgb(1, 2, 3)",
    background: 'url("data:image/svg+xml;',
    image: 7,
    mode: "CSS1Compat",
  });
  expect(asked.filter((url) => !url.startsWith(FOLDER))).toEqual([]);
});

it("shows a large page whole", async () => {
  const size = 20 * 1024 * 1024;
  serve({
    "page.html": [
      "text/html",
      `<p>${"x".repeat(size)}</p><script>parent.postMessage({ type: "report", size: document.querySelector("p").textContent.length }, "*")</script>`,
    ],
  });
  using page = reports();
  await render(<BrowserDocumentFrame src={`${FOLDER}page.html`} title="Page" pdf={false} />);
  await vi.waitFor(() => expect(page.seen).toHaveLength(1), 10_000);
  expect(page.seen[0]).toMatchObject({ size });
});

it("shows no document on the app's own origin", async () => {
  const frame = document.createElement("iframe");
  frame.src = "/n4-frame.html";
  const loaded = new Promise((resolve) => frame.addEventListener("load", resolve));
  document.body.append(frame);
  await loaded;
  frame.contentWindow!.postMessage({ type: "n4-document", html: "<p>injected</p>" }, "*");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(frame.contentDocument!.querySelector("p")).toBeNull();
  expect(frame.contentDocument!.querySelector("script")).not.toBeNull();
  frame.remove();
});

it("tells the caller about the document's load only", async () => {
  serve({
    "page.html": ["text/html", `<div style="height: 9000px"></div>`],
  });
  const loads = vi.fn();
  await render(
    <DocumentFrame src={`${FOLDER}page.html`} title="Page" sandbox="allow-scripts" onLoad={loads} />,
  );
  await vi.waitFor(() => expect(loads).toHaveBeenCalled(), 5_000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(loads).toHaveBeenCalledTimes(1);
});
