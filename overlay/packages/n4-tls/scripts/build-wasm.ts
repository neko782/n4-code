#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot build step; plain Node keeps it easy to audit.
// native/n4tls.c and the pinned OpenSSL as one WebAssembly module for the web app, in
// out/wasm/n4tls.wasm. Needs Emscripten's emcc on PATH. It is standalone: no generated JavaScript,
// only the few imports src/wasm.ts provides.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { buildOpenssl } from "./build-openssl.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
export const wasmPath = NodePath.join(packageDir, "out", "wasm", "n4tls.wasm");

const EXPORTS = [
  "malloc",
  "free",
  ...[
    "client_new",
    "free",
    "feed",
    "handshake",
    "read",
    "write",
    "shutdown",
    "pending_output",
    "take_output",
    "group",
    "cipher",
    "export",
    "openssl_version",
    "last_error",
    "cleanse",
  ].map((name) => `n4tls_${name}`),
];

export async function buildWasm(): Promise<string> {
  const openssl = await buildOpenssl("wasm32");
  NodeFS.mkdirSync(NodePath.dirname(wasmPath), { recursive: true });
  NodeChildProcess.execFileSync(
    "emcc",
    [
      "-O2",
      "-fstack-protector-strong",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-I",
      NodePath.join(openssl, "include"),
      NodePath.join(packageDir, "native", "n4tls.c"),
      NodePath.join(openssl, "lib", "libssl.a"),
      NodePath.join(openssl, "lib", "libcrypto.a"),
      "--no-entry",
      "-sSTANDALONE_WASM",
      "-sALLOW_MEMORY_GROWTH",
      "-sSTACK_SIZE=1MB",
      `-sEXPORTED_FUNCTIONS=${EXPORTS.map((name) => `_${name}`).join(",")}`,
      "-o",
      wasmPath,
    ],
    { stdio: "inherit" },
  );
  return wasmPath;
}

if (import.meta.main) console.log(await buildWasm());
