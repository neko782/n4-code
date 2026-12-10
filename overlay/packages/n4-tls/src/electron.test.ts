// @effect-diagnostics nodeBuiltinImport:off - Spawns real Electron to prove the addon's isolation.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { N4_TLS } from "./config.ts";
import { ADDON, addonBuilt } from "./tls.testkit.ts";

const electron = (() => {
  try {
    const path = NodeModule.createRequire(
      NodePath.resolve(import.meta.dirname, "../../../apps/desktop/package.json"),
    )("electron") as unknown;
    return typeof path === "string" && NodeFS.existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
})();

function runInElectron(mode: "backend" | "main"): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, N4_TLS_ADDON: ADDON };
    if (mode === "backend") env.ELECTRON_RUN_AS_NODE = "1";
    else delete env.ELECTRON_RUN_AS_NODE;
    const child = NodeChildProcess.spawn(
      electron!,
      [...(mode === "main" ? ["--no-sandbox"] : []), "electron.entry.mjs"],
      { cwd: import.meta.dirname, env, stdio: ["ignore", "pipe", "ignore"] },
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("close", () => {
      const line = output.split("\n").find((entry) => entry.startsWith("{"));
      if (line) resolve(JSON.parse(line) as Record<string, unknown>);
      else reject(new Error(`no result from Electron: ${output}`));
    });
  });
}

const hasDisplay = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
const modes = (["backend", "main"] as const).filter((mode) => mode === "backend" || hasDisplay);

describe.runIf(electron !== undefined && addonBuilt).each(modes)("Electron %s process", (mode) => {
  it("runs N4 TLS through the addon and keeps Electron's own TLS working", async () => {
    const result = await runInElectron(mode);
    expect(result).toMatchObject({
      ok: true,
      // Electron's Node reports BoringSSL as 0.0.0; the addon brings its own OpenSSL.
      runtimeOpenssl: "0.0.0",
      backend: expect.stringMatching(/^n4tls addon \(OpenSSL 3\.5\./),
      n4: {
        client: { group: N4_TLS.group, cipher: N4_TLS.ciphersuite },
        server: { group: N4_TLS.group, cipher: N4_TLS.ciphersuite, identity: "electron" },
        echoed: "through the addon",
      },
      before: "https ok",
      after: "https ok",
    });
  });
});
