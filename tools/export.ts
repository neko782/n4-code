#!/usr/bin/env node
// node tools/export.ts <worktree> [--pin <rev>]
// node tools/export.ts <worktree> --stable-override <path>
//
// Writes the worktree's whole change against the pin back into overlay/ and patches/: new paths go
// to the overlay, changed upstream paths become one patch each, generated files are skipped, and
// overlay files or patches that no longer exist are deleted. --pin also rewrites upstream.lock.
//
// --stable-override writes only patches-stable/<path>.patch: the change to <path> in a tree
// materialized for the stable channel (at upstream-stable.lock or the release a stable bump moves
// to), for a file the shared patch cannot serve there or only stable needs changed. An empty change
// deletes the override, or writes an empty one when there is a shared patch for a file stable lacks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  diffPath,
  exportTree,
  flag,
  git,
  hasLock,
  N4_ROOT,
  option,
  PIN_REF,
  readLock,
  STABLE_PATCHES_DIR,
  tryGit,
  writeLock,
} from "./lib.ts";

const args = process.argv.slice(2);
const pinArg = option(args, "--pin");
const overridePath = option(args, "--stable-override");
const quiet = flag(args, "--quiet");
const [worktree, ...rest] = args;
if (worktree === undefined || rest.length > 0 || (pinArg !== undefined && overridePath !== undefined)) {
  console.error("usage: node tools/export.ts <worktree> [--pin <rev> | --stable-override <path>]");
  process.exit(2);
}
const dir = NodePath.resolve(worktree);
const recorded = tryGit(dir, ["rev-parse", "--verify", "--quiet", PIN_REF]).stdout.trim();

if (overridePath !== undefined) {
  // The pin the tree was materialized at: the stable pin, or the release a stable bump moves to.
  const stable = recorded !== "" ? recorded : git(dir, ["rev-parse", "--verify", `${readLock(N4_ROOT, "stable")}^{commit}`]);
  const target = NodePath.join(N4_ROOT, STABLE_PATCHES_DIR, `${overridePath}.patch`);
  const missing =
    !tryGit(dir, ["cat-file", "-e", `${stable}:${overridePath}`]).ok &&
    !NodeFS.existsSync(NodePath.join(dir, overridePath));
  const patch = missing ? Buffer.alloc(0) : diffPath(dir, stable, overridePath);
  if (patch.length === 0 && missing && NodeFS.existsSync(NodePath.join(N4_ROOT, "patches", `${overridePath}.patch`))) {
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, "");
    console.log(`export: the stable pin has no ${overridePath}; wrote an empty ${STABLE_PATCHES_DIR}/${overridePath}.patch`);
  } else if (patch.length === 0) {
    NodeFS.rmSync(target, { force: true });
    console.log(`export: no change to ${overridePath} at the stable pin; removed ${STABLE_PATCHES_DIR}/${overridePath}.patch`);
  } else {
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, patch);
    console.log(`export: wrote ${STABLE_PATCHES_DIR}/${overridePath}.patch`);
  }
  process.exit(0);
}

const lock = readLock(N4_ROOT);
const pin = git(dir, ["rev-parse", "--verify", `${pinArg ?? lock}^{commit}`]);
if (
  pinArg === undefined &&
  recorded !== "" &&
  recorded !== pin &&
  hasLock(N4_ROOT, "stable") &&
  recorded === readLock(N4_ROOT, "stable")
) {
  console.error(
    `export: ${dir} is at the stable pin. Patches are kept against the nightly pin (upstream.lock): make the change in a tree materialized there, or use --stable-override <path> for a file the shared patch cannot serve at the stable pin (docs/RELEASING.md).`,
  );
  process.exit(1);
}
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
