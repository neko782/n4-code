interface Env {
  /** The GitHub Pages site holding `latest/` and `nightly/`. */
  readonly PAGES_URL: string;
}

const CHANNEL_COOKIE = "n4_web_channel";
const SECURITY_HEADERS = {
  // The page's own policy is in its HTML; a meta tag can't say who may frame it. The app frames
  // its EPUB preview.
  "content-security-policy": "frame-ancestors 'self'",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
};
const KEPT_HEADERS = ["content-type", "etag", "last-modified"];

const channelOf = (request: Request) =>
  /(?:^|;\s*)n4_web_channel=nightly(?:;|$)/.test(request.headers.get("cookie") ?? "")
    ? "nightly"
    : "latest";

/** Upstream's settings page sends the browser here to switch channels. */
function switchChannel(url: URL): Response {
  const channel = url.searchParams.get("channel") === "nightly" ? "nightly" : "latest";
  return new Response(null, {
    status: 302,
    headers: {
      ...SECURITY_HEADERS,
      location: "/",
      "cache-control": "no-store",
      "set-cookie": `${CHANNEL_COOKIE}=${channel}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
    },
  });
}

/**
 * Serves the web app from GitHub Pages on an origin of its own, so nothing else published on
 * github.io shares its storage, and with the headers and routes Pages can't have.
 */
export async function serve(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const url = new URL(request.url);
  if (url.pathname === "/__t3code/channel") return switchChannel(url);
  // Every page of the app is index.html, whatever its address; only it loads the other files.
  const page =
    url.pathname === "/" ||
    (request.headers.get("accept")?.includes("text/html") && !url.pathname.endsWith(".html"));
  const path = page ? "/index.html" : url.pathname;
  const asked = new Headers();
  const etag = request.headers.get("if-none-match");
  if (etag !== null) asked.set("if-none-match", etag);
  const found = await fetch(`${env.PAGES_URL}/${channelOf(request)}${path}`, {
    method: request.method,
    headers: asked,
  });

  const headers = new Headers(SECURITY_HEADERS);
  for (const name of KEPT_HEADERS) {
    const value = found.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (found.status !== 200 && found.status !== 304) {
    headers.set("content-type", "text/plain; charset=utf-8");
    headers.set("cache-control", "no-store");
    const status = found.status === 404 ? 404 : 502;
    return new Response(status === 404 ? "Not found" : "Unavailable", { status, headers });
  }
  // Names under assets/ carry a content hash; anything else can change with the next build or
  // with the channel.
  headers.set(
    "cache-control",
    path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
  );
  headers.set("vary", "cookie, accept");
  return new Response(found.body, { status: found.status, headers });
}

export default { fetch: serve } satisfies ExportedHandler<Env>;
