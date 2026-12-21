import { afterEach, expect, it, vi } from "vite-plus/test";

import { serve } from "./worker.ts";

const env = { PAGES_URL: "https://pages.test/n4-code" };
afterEach(() => void vi.unstubAllGlobals());

function pages(status = 200) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    return new Response(status === 200 ? "body" : null, {
      status,
      headers: { "content-type": "text/javascript", etag: '"1"', "x-github-request-id": "x" },
    });
  });
  return asked;
}
const get = (path: string, headers: Record<string, string> = {}) =>
  serve(new Request(`https://n4.test${path}`, { headers }), env);

it("serves the app at every page address and files by name", async () => {
  const asked = pages();
  const page = await get("/threads/a.b/c", { accept: "text/html,*/*" });
  await get("/");
  await get("/epub-preview.html", { accept: "text/html,*/*" });
  const asset = await get("/assets/index-abc.js");
  expect(asked).toEqual([
    "https://pages.test/n4-code/latest/index.html",
    "https://pages.test/n4-code/latest/index.html",
    "https://pages.test/n4-code/latest/epub-preview.html",
    "https://pages.test/n4-code/latest/assets/index-abc.js",
  ]);
  expect(page.headers.get("cache-control")).toBe("no-cache");
  expect(page.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
  expect(asset.headers.get("cache-control")).toContain("immutable");
  expect(asset.headers.get("x-github-request-id")).toBeNull();
});

it("remembers the channel in a cookie", async () => {
  const asked = pages();
  const nightly = await get("/__t3code/channel?channel=nightly");
  expect(nightly.status).toBe(302);
  const cookie = nightly.headers.get("set-cookie")!.split(";")[0]!;
  await get("/n4-sw.js", { cookie: `a=b; ${cookie}` });
  const latest = await get("/__t3code/channel?channel=other");
  await get("/n4-sw.js", { cookie: latest.headers.get("set-cookie")!.split(";")[0]! });
  expect(asked).toEqual([
    "https://pages.test/n4-code/nightly/n4-sw.js",
    "https://pages.test/n4-code/latest/n4-sw.js",
  ]);
});

it("does not cache a missing file, or pass on other methods", async () => {
  pages(404);
  const missing = await get("/assets/old.js");
  expect(missing.status).toBe(404);
  expect(missing.headers.get("cache-control")).toBe("no-store");
  const post = await serve(new Request("https://n4.test/", { method: "POST" }), env);
  expect(post.status).toBe(405);
});
