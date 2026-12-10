import { isN4Build } from "@t3tools/n4-build";
import * as Effect from "effect/Effect";

// N4's launcher is still named `t3`, so a first launch could take over T3 Code's command in
// ~/.local/bin. In N4 builds nothing is installed unasked; Settings can still install it.
export const n4FirstLaunchCliInstall = (install: Effect.Effect<void>): Effect.Effect<void> =>
  Effect.suspend(() => (isN4Build() ? Effect.void : install));
