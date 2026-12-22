#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - A one-shot CI build step; plain Node keeps it easy to audit.
// @effect-diagnostics globalConsole:off - Progress lines for the CI log.
/**
 * Builds the hosted web app into apps/web/dist, from a rebranded checkout, with Emscripten's emcc
 * on PATH:
 *
 *   N4_BUILD=1 node scripts/n4/build-web.ts --channel latest|nightly --version <N4 version>
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { N4_BRAND } from "@t3tools/n4-build";

import { buildWasm } from "../../packages/n4-tls/scripts/build-wasm.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "../..");

/** The page's policy: only its own scripts run, since any script here can read the servers' keys. */
export function contentSecurityPolicy(html: string): string {
  const hashes = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
    ([, code]) => `'sha256-${NodeCrypto.createHash("sha256").update(code!).digest("base64")}'`,
  );
  return [
    "default-src 'self'",
    ["script-src 'self' 'wasm-unsafe-eval'", ...hashes].join(" "),
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data: blob: https://*.n4.invalid",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob: https:",
    "frame-src 'self' blob: https:",
    // Servers answer at tunnel hostnames nobody can list ahead of time; loopback is this machine's.
    `connect-src 'self' data: blob: wss: ws://127.0.0.1:* ws://localhost:* https://*.n4.invalid ${N4_BRAND.meetUrl}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

export function withContentSecurityPolicy(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(html)}" />`;
  const patched = html.replace(/<meta charset="[^"]*"\s*\/?>/i, (charset) => charset + meta);
  if (patched === html) throw new Error("index.html has no charset meta to put the CSP after");
  return patched;
}

async function main(): Promise<void> {
  const { values } = NodeUtil.parseArgs({
    options: { channel: { type: "string" }, version: { type: "string" } },
  });
  const { channel, version } = values;
  if ((channel !== "latest" && channel !== "nightly") || !version) {
    throw new Error("usage: build-web.ts --channel latest|nightly --version <N4 version>");
  }
  const wasm = await buildWasm();
  const run = (command: string, args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(command, args, {
      cwd: ROOT,
      stdio: "inherit",
      env: {
        ...process.env,
        N4_BUILD: "1",
        T3CODE_WEB_SOURCEMAP: "0",
        APP_VERSION: version,
        VITE_HOSTED_APP_CHANNEL: channel,
        VITE_HOSTED_APP_URL: N4_BRAND.webAppUrl,
      },
    });
  run("vp", ["run", "--filter", "@t3tools/web", "build"]);
  run(process.execPath, ["scripts/apply-web-brand-assets.ts", "--channel", channel]);

  const dist = NodePath.join(ROOT, "apps/web/dist");
  // Upstream's claims on this site's links are for its own mobile apps.
  NodeFS.rmSync(NodePath.join(dist, ".well-known"), { recursive: true });
  NodeFS.copyFileSync(wasm, NodePath.join(dist, "n4tls.wasm"));
  NodeFS.chmodSync(NodePath.join(dist, "n4tls.wasm"), 0o644);
  for (const file of ["n4-sw.js", "n4-frame.html"]) {
    NodeFS.copyFileSync(NodePath.join(ROOT, "apps/web", file), NodePath.join(dist, file));
  }
  const index = NodePath.join(dist, "index.html");
  NodeFS.writeFileSync(index, withContentSecurityPolicy(NodeFS.readFileSync(index, "utf8")));
  console.log(`n4: web app ${version} (${channel}) in ${dist}`);
}

if (import.meta.main) await main();
