#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalConsole:off - A one-shot build step; plain Node keeps it easy to audit.
/**
 * Builds the Electron addon (n4tls.c + its Node-API binding, OpenSSL linked in statically) for
 * this machine's platform, or the one given: out/addon/<platform>-<arch>/n4tls.node.
 *
 *   node scripts/build-addon.ts [<platform>-<arch>]
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { buildOpenssl } from "./build-openssl.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const gypDir = NodePath.join(packageDir, "native", "node");
const require = NodeModule.createRequire(import.meta.url);

export const addonPath = (target: string): string =>
  NodePath.join(packageDir, "out", "addon", target, "n4tls.node");

function electronVersion(): string {
  const desktop = JSON.parse(
    NodeFS.readFileSync(NodePath.join(packageDir, "../../apps/desktop/package.json"), "utf8"),
  ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const version = desktop.dependencies?.electron ?? desktop.devDependencies?.electron;
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`apps/desktop must pin an exact electron version, found ${version}`);
  }
  return version;
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- A build script with no Effect runtime.
export async function buildAddon(target = `${process.platform}-${process.arch}`): Promise<string> {
  const arch = target.split("-")[1];
  if (!arch) throw new Error(`bad target ${target}`);
  const opensslDir = await buildOpenssl(target);
  const nodeGyp = require.resolve("node-gyp/bin/node-gyp.js");
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      nodeGyp,
      "rebuild",
      `--target=${electronVersion()}`,
      `--arch=${arch}`,
      "--dist-url=https://electronjs.org/headers",
    ],
    // binding.gyp sits out of the package root so pnpm doesn't build it on install.
    { cwd: gypDir, env: { ...process.env, N4_OPENSSL_DIR: opensslDir }, stdio: "inherit" },
  );
  const out = addonPath(target);
  NodeFS.mkdirSync(NodePath.dirname(out), { recursive: true });
  NodeFS.copyFileSync(NodePath.join(gypDir, "build", "Release", "n4tls.node"), out);
  return out;
}

if (import.meta.main) console.log(await buildAddon(process.argv[2]));
