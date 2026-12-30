// @effect-diagnostics nodeBuiltinImport:off -- tiny dependency-free helper shared with non-Effect entrypoints.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isN4Build, N4_BRAND } from "./index.ts";

export { isN4Build };

type Env = Readonly<Record<string, string | undefined>>;

/** N4 data home: `N4CODE_HOME`, else `~/.n4`. Never `~/.t3`. */
export function resolveN4Home(homeDir: string, env: Env = process.env): string {
  const explicit = env.N4CODE_HOME?.trim();
  return explicit ? NodePath.resolve(explicit) : NodePath.join(homeDir, N4_BRAND.homeDirName);
}

/**
 * In an N4 build, points `T3CODE_HOME` at the N4 home before anything reads it, so no
 * inherited `T3CODE_HOME` can steer an N4 process into a T3 Code data directory.
 */
export function applyN4Home(
  homeDir: string = NodeOS.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isN4Build(env)) env.T3CODE_HOME = resolveN4Home(homeDir, env);
}
