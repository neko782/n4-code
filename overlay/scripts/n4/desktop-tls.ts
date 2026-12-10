// @effect-diagnostics nodeBuiltinImport:off - Plain path lookup for electron-builder's config.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isN4Build } from "@t3tools/n4-build/node";

const PLATFORMS = { linux: "linux", mac: "darwin", win: "win32" } as const;

/**
 * The N4 TLS addon (packages/n4-tls, built by its build:addon script) as an extraResource the
 * desktop loads from `<resources>/n4-tls/n4tls.node`. Nothing outside an N4 build.
 */
export function n4DesktopExtraResources(
  platform: keyof typeof PLATFORMS,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- electron-builder's config, outside Effect; no arch means this host's.
  arch: "arm64" | "x64" | "universal" = process.arch === "arm64" ? "arm64" : "x64",
): ReadonlyArray<{ readonly from: string; readonly to: string }> {
  if (!isN4Build()) return [];
  if (arch === "universal")
    throw new Error("N4 desktop builds are per architecture, not universal");
  const target = `${PLATFORMS[platform]}-${arch}`;
  const from = NodePath.resolve(
    import.meta.dirname,
    "../../packages/n4-tls/out/addon",
    target,
    "n4tls.node",
  );
  if (!NodeFS.existsSync(from)) {
    throw new Error(
      `N4 TLS addon missing at ${from}; run vp run --filter @t3tools/n4-tls build:addon ${target}`,
    );
  }
  return [{ from, to: "n4-tls/n4tls.node" }];
}
