// @effect-diagnostics nodeBuiltinImport:off - Runs before the Effect runtime exists.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { applyN4Home, isN4Build } from "@t3tools/n4-build/node";
import { ADDON_PATH_ENV } from "@t3tools/n4-tls/node";
import { app } from "electron";

/**
 * Process-wide N4 setup, before anything reads the environment: the N4 data home, and the TLS
 * addon both this process and the backend it spawns load (Electron's own TLS is BoringSSL,
 * which lacks the N4 group and external PSKs).
 *
 * The addon path is always this process's own, never an inherited one: an update restart (or
 * any launch from an N4 process) passes the old environment on, and an AppImage's old path is a
 * mount that no longer exists, so the gateway would fail to load the addon and never start.
 */
export function prepareN4Desktop(env: NodeJS.ProcessEnv = process.env): void {
  applyN4Home(NodeOS.homedir(), env);
  if (!isN4Build(env)) return;
  env[ADDON_PATH_ENV] = app.isPackaged
    ? NodePath.join(process.resourcesPath, "n4-tls", "n4tls.node")
    : NodePath.join(
        app.getAppPath(),
        "../../packages/n4-tls/out/addon",
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before any Effect runtime.
        `${process.platform}-${process.arch}`,
        "n4tls.node",
      );
}
