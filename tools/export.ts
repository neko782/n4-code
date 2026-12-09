#!/usr/bin/env node
// node tools/export.ts <worktree> [--pin <rev>]
//
// Writes the worktree's whole change against the pin back into overlay/ and patches/: new paths go
// to the overlay, changed upstream paths become one patch each, generated files are skipped, and
// overlay files or patches that no longer exist are deleted. --pin also rewrites upstream.lock.
import * as NodePath from "node:path";

import { exportTree, flag, git, N4_ROOT, option, PIN_REF, readLock, tryGit, writeLock } from "./lib.ts";

const args = process.argv.slice(2);
const pinArg = option(args, "--pin");
const quiet = flag(args, "--quiet");
const [worktree, ...rest] = args;
if (worktree === undefined || rest.length > 0) {
  console.error("usage: node tools/export.ts <worktree> [--pin <rev>]");
  process.exit(2);
}
const dir = NodePath.resolve(worktree);
const lock = readLock(N4_ROOT);
const pin = git(dir, ["rev-parse", "--verify", `${pinArg ?? lock}^{commit}`]);
const recorded = tryGit(dir, ["rev-parse", "--verify", "--quiet", PIN_REF]).stdout.trim();
if (pinArg === undefined && recorded !== "" && recorded !== pin) {
  console.error(
    `export: ${dir} was materialized at ${recorded.slice(0, 10)} but upstream.lock is ${pin.slice(0, 10)}. Pass --pin ${recorded.slice(0, 10)} to move the pin, or re-materialize.`,
  );
  process.exit(1);
}
const result = exportTree(dir, pin, N4_ROOT);
if (pin !== lock) {
  writeLock(N4_ROOT, pin);
  console.log(`export: upstream.lock ${lock.slice(0, 10)} -> ${pin.slice(0, 10)}`);
}
if (!quiet) {
  console.log(
    `export: ${result.overlay.length} overlay files, ${result.patches.length} patches; skipped generated: ${result.skipped.length}`,
  );
  console.log(git(N4_ROOT, ["status", "--short", "--", "overlay", "patches", "upstream.lock"]) || "export: no changes");
}
