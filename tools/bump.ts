#!/usr/bin/env node
// node tools/bump.ts [upstream-ref] [--channel nightly|stable] [--dir <checkout>] [--reference <t3code clone>]
//                    [--no-checks] [--report <file>] [--stable-report <file>] [--target <file>]
//
// Moves a pin: nightly (upstream.lock) to upstream-ref (default: upstream's newest
// vX.Y.Z-nightly.YYYYMMDD.N tag, the commit T3's own nightly built; never backwards: a pin that
// already contains it stays put), stable (upstream-stable.lock) to a release tag (default:
// upstream's newest vX.Y.Z tag). --target writes the commit it moves to. Materializes
// there, then typechecks the packages N4 touches, runs the N4 tests, `vp run i18n:check` and a
// rebrand dry run. Only when all of that passes does it write the lock. On failure it names each
// failing patch or check and leaves the pin alone.
//
// Both pins share one patch set, exported against the nightly pin: a nightly bump refreshes
// patches/ and then checks they still apply at the stable pin (reported in --stable-report, without
// failing the bump); a stable bump never rewrites patches/.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  exportTree,
  flag,
  git,
  hasLock,
  LOCK_FILES,
  listFiles,
  materialize,
  N4_ROOT,
  newestNightlyTag,
  newestStableTag,
  option,
  parseChannel,
  patchSource,
  prepareCheckout,
  printMaterialize,
  readLockEntry,
  resolvePin,
  STABLE_PATCHES_DIR,
  tryGit,
  UPSTREAM_URL,
  writeLock,
} from "./lib.ts";

const args = process.argv.slice(2);
const channel = parseChannel(option(args, "--channel"));
const dir = NodePath.resolve(option(args, "--dir") ?? NodePath.join(N4_ROOT, "..", "n4-code-bump"));
const reference = option(args, "--reference");
const report = option(args, "--report");
const stableReport = option(args, "--stable-report");
const targetFile = option(args, "--target");
const checks = !flag(args, "--no-checks");
const [refArg, ...rest] = args;
if (rest.length > 0) {
  console.error(
    "usage: node tools/bump.ts [upstream-ref] [--channel nightly|stable] [--dir <checkout>] [--reference <t3code clone>] [--no-checks] [--report <file>] [--stable-report <file>] [--target <file>]",
  );
  process.exit(2);
}
const lockFile = LOCK_FILES[channel];
const hasCheckout = () => NodeFS.existsSync(NodePath.join(dir, ".git"));

/** The stable tag to move to: the argument, or upstream's newest vX.Y.Z tag. */
function stableTarget(): string {
  if (refArg !== undefined) return refArg;
  const remote = hasCheckout() ? "upstream" : UPSTREAM_URL;
  const tag = newestStableTag(git(hasCheckout() ? dir : N4_ROOT, ["ls-remote", "--tags", remote, "v*"]));
  if (tag === undefined) throw new Error("bump: upstream has no vX.Y.Z tag");
  return tag;
}
/** The nightly tag to move to by default: upstream's newest vX.Y.Z-nightly.YYYYMMDD.N tag. */
function nightlyTarget(): string {
  const remote = hasCheckout() ? "upstream" : UPSTREAM_URL;
  const tag = newestNightlyTag(git(hasCheckout() ? dir : N4_ROOT, ["ls-remote", "--tags", remote, "v*-nightly.*"]));
  if (tag === undefined) throw new Error("bump: upstream has no vX.Y.Z-nightly.YYYYMMDD.N tag");
  return tag;
}
const ref = channel === "stable" ? stableTarget() : (refArg ?? nightlyTarget());

const failures: string[] = [];
const finish = (): never => {
  if (report !== undefined) NodeFS.writeFileSync(report, failures.map((line) => `- ${line}\n`).join(""));
  if (failures.length > 0) {
    console.error(`bump: FAILED, ${lockFile} stays at ${lockLabel()}:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  process.exit(0);
};

function lockLabel(): string {
  if (!hasLock(N4_ROOT, channel)) return "(none)";
  const entry = readLockEntry(N4_ROOT, channel);
  return entry.tag ?? entry.pin.slice(0, 10);
}

if (git(N4_ROOT, ["status", "--porcelain", "--", "overlay", "patches", STABLE_PATCHES_DIR, ...Object.values(LOCK_FILES)]) !== "") {
  console.error("bump: commit or discard your changes to overlay/, patches/, patches-stable/ and the locks first.");
  process.exit(1);
}

const old = lockLabel();
prepareCheckout({ dir, reference, force: true }, (line) => console.log(line));
// A fresh fetch so upstream/main means today's upstream, not the checkout's last fetch.
if (ref.startsWith("upstream/")) tryGit(dir, ["fetch", "-q", "upstream", ref.slice("upstream/".length)]);
const target = resolvePin(dir, ref);
if (targetFile !== undefined) NodeFS.writeFileSync(targetFile, `${target}\n`);
console.log(`bump: ${channel} target ${ref === target ? target.slice(0, 10) : `${ref} (${target.slice(0, 10)})`}`);

// The default nightly target is T3's latest nightly, which can trail a pin moved by hand to a newer
// upstream commit. Never move the pin back.
if (channel === "nightly" && refArg === undefined && hasLock(N4_ROOT, "nightly")) {
  const current = resolvePin(dir, readLockEntry(N4_ROOT, "nightly").pin);
  if (tryGit(dir, ["merge-base", "--is-ancestor", target, current]).ok) {
    console.log(`bump: upstream.lock ${current.slice(0, 10)} already contains ${ref}; nothing to do`);
    if (targetFile !== undefined) NodeFS.writeFileSync(targetFile, `${current}\n`);
    finish();
  }
}

const result = materialize({ dir, reference, force: true, pin: target, channel });
printMaterialize(result);
for (const { patch, reason } of result.failures) {
  failures.push(`patch \`${patchSource(patch, result.overridden)}\`: ${reason}`);
}
for (const path of result.importMerged) console.log(`bump: ${path.endsWith("package.json") ? "dependencies" : "imports"} auto-merged in ${path}`);
if (failures.length > 0) finish();
console.log(`bump: ${channel} ${old} -> ${channel === "stable" ? ref : result.pin.slice(0, 10)}, every patch applied`);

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

/** Every upstream path N4 adds or patches. */
const n4Paths = new Set([
  ...listFiles(NodePath.join(N4_ROOT, "overlay")),
  ...listFiles(NodePath.join(N4_ROOT, "patches")).map((path) => path.replace(/\.patch$/, "")),
  ...(channel === "stable" ? listFiles(NodePath.join(N4_ROOT, STABLE_PATCHES_DIR)) : []).map((path) =>
    path.replace(/\.patch$/, ""),
  ),
]);

/**
 * Workspace packages (by dir) holding a file N4 adds or patches: `scripted` have a typecheck
 * script; `plain` (apps/web, apps/mobile, ...) only a tsconfig.json.
 */
function affectedPackages(): { readonly scripted: string[]; readonly plain: string[] } {
  const scripted = new Set<string>();
  const plain = new Set<string>();
  for (const path of n4Paths) {
    for (let current = NodePath.posix.dirname(path); current !== "." && current !== ""; current = NodePath.posix.dirname(current)) {
      const manifest = NodePath.join(dir, current, "package.json");
      if (!NodeFS.existsSync(manifest)) continue;
      if (hasTypecheck(NodePath.join(dir, current))) scripted.add(current);
      else if (NodeFS.existsSync(NodePath.join(dir, current, "tsconfig.json"))) plain.add(current);
      break;
    }
  }
  return { scripted: [...scripted].sort(), plain: [...plain].sort() };
}

/**
 * Type checks a package that has no typecheck script with upstream's own `effect-tsgo tsc`, failing
 * only on errors in files N4 adds or patches: upstream's main is not always clean, and its errors
 * are not N4's to fix. Catches N4 code that uses an export upstream removed, which a bundler may
 * only warn about (Metro) or report as a build failure much later.
 */
function checkN4Types(pkg: string): void {
  const name = `types ${pkg}`;
  const tsgo = NodePath.join(dir, "node_modules/.bin/effect-tsgo");
  const started = Date.now();
  if (!NodeFS.existsSync(tsgo)) {
    console.error(`bump: FAIL ${name}: ${tsgo} is missing`);
    failures.push(`check \`${name}\` failed: upstream no longer installs effect-tsgo; update tools/bump.ts`);
    return;
  }
  const output = NodeChildProcess.spawnSync(tsgo, ["tsc", "-p", "tsconfig.json", "--noEmit", "--pretty", "false"], {
    cwd: NodePath.join(dir, pkg),
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  const text = `${output.stdout ?? ""}${output.stderr ?? ""}`;
  NodeFS.writeFileSync(NodePath.join(logs, `${name.replace(/[^a-z0-9]+/gi, "-")}.log`), text);
  const seconds = Math.round((Date.now() - started) / 1000);
  const errors = text.split("\n").filter((line) => / error TS\d+:/.test(line));
  const ours = errors.filter((line) => {
    const file = /^(.+?)\(\d+,\d+\)/.exec(line)?.[1];
    return file !== undefined && n4Paths.has(NodePath.posix.join(pkg, file.replaceAll("\\", "/")));
  });
  if (output.status === 0 || (errors.length > 0 && ours.length === 0)) {
    const upstream = errors.length > 0 ? `, ${errors.length} upstream error(s) ignored` : "";
    console.log(`bump: ok   ${name} (${seconds}s${upstream})`);
    return;
  }
  // No parsable error but a failed run (a crash, a bad tsconfig) is a failure too.
  const shown = (ours.length > 0 ? ours : text.trim().split("\n")).slice(-15).join("\n");
  console.error(`bump: FAIL ${name} (${seconds}s)\n${shown}`);
  failures.push(`check \`${name}\` failed\n\n  \`\`\`\n${shown.replace(/^/gm, "  ")}\n  \`\`\``);
}

if (checks) {
  const packages = affectedPackages();
  for (const pkg of packages.scripted) check(`typecheck ${pkg}`, NodePath.join(dir, pkg), vp, ["run", "typecheck"]);
  for (const pkg of packages.plain) checkN4Types(pkg);
  // The TLS policy tests drive `openssl s_client`/`s_server` 3.5+; runners ship 3.0, so build the
  // pinned release's CLI (packages/n4-tls/out/openssl-cli), which the tests prefer over PATH's.
  check("OpenSSL CLI", dir, process.execPath, ["packages/n4-tls/scripts/build-openssl.ts", "cli"]);
  check(
    "N4 tests",
    dir,
    vp,
    ["test", "run", "--passWithNoTests", "packages/n4-", "scripts/n4", "infra/n4-"],
    { HOME: home, N4CODE_HOME: NodePath.join(home, "n4") },
  );
  check("i18n:check", dir, vp, ["run", "i18n:check"]);
  check("rebrand dry run", dir, process.execPath, ["scripts/n4/rebrand.ts"], { N4_BUILD: "1" });
  git(dir, ["checkout", "--quiet", "--force", "HEAD", "--", "."]);
  git(dir, ["clean", "-fdq"]);
}
if (failures.length > 0) finish();

if (channel === "stable") {
  writeLock(N4_ROOT, result.pin, "stable", ref);
  console.log(`bump: ${lockFile} -> ${ref} (${result.pin.slice(0, 10)}); patches/ unchanged`);
  finish();
}

const exported = exportTree(dir, result.pin, N4_ROOT);
writeLock(N4_ROOT, result.pin);
const changed = git(N4_ROOT, ["status", "--short", "--", "overlay", "patches", "upstream.lock"]);
console.log(
  `bump: upstream.lock -> ${result.pin.slice(0, 10)}; ${exported.patches.length} patches, ${exported.overlay.length} overlay files${changed ? `\n${changed}` : ", nothing else changed"}`,
);

// The refreshed patches must still serve the stable pin.
if (hasLock(N4_ROOT, "stable")) {
  const stable = readLockEntry(N4_ROOT, "stable");
  const stableDir = `${dir}-stable`;
  const stableFailures: string[] = [];
  try {
    const applied = materialize({
      dir: stableDir,
      reference: NodeFS.existsSync(stableDir) ? undefined : dir,
      pin: stable.pin,
      channel: "stable",
      generate: false,
      force: true,
      log: () => undefined,
    });
    for (const { patch, reason } of applied.failures) {
      stableFailures.push(`patch \`${patchSource(patch, applied.overridden)}\`: ${reason}`);
    }
  } catch (error) {
    stableFailures.push(`could not materialize the stable pin: ${error instanceof Error ? error.message : String(error)}`);
  }
  const label = stable.tag ?? stable.pin.slice(0, 10);
  if (stableFailures.length === 0) console.log(`bump: every patch still applies at the stable pin ${label}`);
  else {
    console.error(`bump: WARNING, ${stableFailures.length} patch(es) no longer apply at the stable pin ${label}:`);
    for (const failure of stableFailures) console.error(`  - ${failure}`);
  }
  if (stableReport !== undefined) {
    NodeFS.writeFileSync(stableReport, stableFailures.map((line) => `- ${line}\n`).join(""));
  }
}
finish();
