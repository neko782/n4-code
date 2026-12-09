#!/usr/bin/env node
// node tools/bump.ts [upstream-ref] [--dir <checkout>] [--reference <t3code clone>] [--no-checks]
//
// Moves the pin to upstream-ref (default upstream/main): materializes there, then typechecks the
// packages N4 touches, runs the N4 tests, `vp run i18n:check` and a rebrand dry run. Only when all
// of that passes does it rewrite patches/ and upstream.lock. On failure it names each failing patch
// or check and leaves the pin alone.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  exportTree,
  flag,
  git,
  listFiles,
  materialize,
  N4_ROOT,
  option,
  printMaterialize,
  readLock,
  resolvePin,
  tryGit,
  writeLock,
} from "./lib.ts";

const args = process.argv.slice(2);
const dir = NodePath.resolve(option(args, "--dir") ?? NodePath.join(N4_ROOT, "..", "n4-code-bump"));
const reference = option(args, "--reference");
const report = option(args, "--report");
const checks = !flag(args, "--no-checks");
const [ref = "upstream/main", ...rest] = args;
if (rest.length > 0) {
  console.error("usage: node tools/bump.ts [upstream-ref] [--dir <checkout>] [--reference <t3code clone>] [--no-checks] [--report <file>]");
  process.exit(2);
}

const failures: string[] = [];
const finish = (): never => {
  if (report !== undefined) NodeFS.writeFileSync(report, failures.map((line) => `- ${line}\n`).join(""));
  if (failures.length > 0) {
    console.error(`bump: FAILED, pin stays at ${readLock(N4_ROOT).slice(0, 10)}:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  process.exit(0);
};

if (git(N4_ROOT, ["status", "--porcelain", "--", "overlay", "patches", "upstream.lock"]) !== "") {
  console.error("bump: commit or discard your changes to overlay/, patches/ and upstream.lock first.");
  process.exit(1);
}

const old = readLock(N4_ROOT);
// A fresh fetch so upstream/main means today's upstream, not the checkout's last fetch.
if (NodeFS.existsSync(NodePath.join(dir, ".git")) && ref.startsWith("upstream/")) {
  tryGit(dir, ["fetch", "-q", "upstream", ref.slice("upstream/".length)]);
}
const result = materialize({
  dir,
  reference,
  force: true,
  pin: NodeFS.existsSync(NodePath.join(dir, ".git")) ? resolvePin(dir, ref) : ref,
});
printMaterialize(result);
for (const { patch, reason } of result.failures) failures.push(`patch \`patches/${patch}\`: ${reason}`);
for (const path of result.importMerged) console.log(`bump: imports auto-merged in ${path}`);
if (failures.length > 0) finish();
console.log(`bump: ${old.slice(0, 10)} -> ${result.pin.slice(0, 10)}, every patch applied`);

const logs = git(dir, ["rev-parse", "--path-format=absolute", "--git-path", "n4-bump"]);
NodeFS.mkdirSync(logs, { recursive: true });
const home = NodePath.join(logs, "home");
NodeFS.rmSync(home, { recursive: true, force: true });
NodeFS.mkdirSync(NodePath.join(home, "n4"), { recursive: true });
const vp = NodePath.join(dir, "node_modules/.bin/vp");

function check(name: string, cwd: string, command: string, commandArgs: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}): boolean {
  const log = NodePath.join(logs, `${name.replace(/[^a-z0-9]+/gi, "-")}.log`);
  const started = Date.now();
  const output = NodeChildProcess.spawnSync(command, commandArgs, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  NodeFS.writeFileSync(log, `${output.stdout ?? ""}${output.stderr ?? ""}`);
  const seconds = Math.round((Date.now() - started) / 1000);
  if (output.status === 0) {
    console.log(`bump: ok   ${name} (${seconds}s)`);
    return true;
  }
  const tail = `${output.stdout ?? ""}${output.stderr ?? ""}`.trim().split("\n").slice(-15).join("\n");
  console.error(`bump: FAIL ${name} (${seconds}s, log ${log})\n${tail}`);
  failures.push(`check \`${name}\` failed (last lines below)\n\n  \`\`\`\n${tail.replace(/^/gm, "  ")}\n  \`\`\``);
  return false;
}

/** A `typecheck` script in package.json, or a Vite+ `typecheck` task in vite.config. */
function hasTypecheck(pkg: string): boolean {
  const scripts = JSON.parse(NodeFS.readFileSync(NodePath.join(pkg, "package.json"), "utf8")).scripts ?? {};
  if (scripts.typecheck !== undefined) return true;
  return ["vite.config.ts", "vite.config.mts", "vite.config.js"].some((name) => {
    const config = NodePath.join(pkg, name);
    return NodeFS.existsSync(config) && /\btypecheck\s*:/.test(NodeFS.readFileSync(config, "utf8"));
  });
}

/** Workspace packages (by dir) holding a file N4 adds or patches and having a typecheck script. */
function affectedPackages(): string[] {
  const paths = [
    ...listFiles(NodePath.join(N4_ROOT, "overlay")),
    ...listFiles(NodePath.join(N4_ROOT, "patches")).map((path) => path.replace(/\.patch$/, "")),
  ];
  const packages = new Set<string>();
  for (const path of paths) {
    for (let current = NodePath.posix.dirname(path); current !== "." && current !== ""; current = NodePath.posix.dirname(current)) {
      const manifest = NodePath.join(dir, current, "package.json");
      if (!NodeFS.existsSync(manifest)) continue;
      if (hasTypecheck(NodePath.join(dir, current))) packages.add(current);
      break;
    }
  }
  return [...packages].sort();
}

if (checks) {
  for (const pkg of affectedPackages()) check(`typecheck ${pkg}`, NodePath.join(dir, pkg), vp, ["run", "typecheck"]);
  check(
    "N4 tests",
    dir,
    vp,
    ["test", "run", "--passWithNoTests", "packages/n4-", "scripts/n4", "infra/n4-meet"],
    { HOME: home, N4CODE_HOME: NodePath.join(home, "n4") },
  );
  check("i18n:check", dir, vp, ["run", "i18n:check"]);
  check("rebrand dry run", dir, process.execPath, ["scripts/n4/rebrand.ts"], { N4_BUILD: "1" });
  git(dir, ["checkout", "--quiet", "--force", "HEAD", "--", "."]);
  git(dir, ["clean", "-fdq"]);
}
if (failures.length > 0) finish();

const exported = exportTree(dir, result.pin, N4_ROOT);
writeLock(N4_ROOT, result.pin);
const changed = git(N4_ROOT, ["status", "--short", "--", "overlay", "patches", "upstream.lock"]);
console.log(
  `bump: upstream.lock -> ${result.pin.slice(0, 10)}; ${exported.patches.length} patches, ${exported.overlay.length} overlay files${changed ? `\n${changed}` : ", nothing else changed"}`,
);
finish();
