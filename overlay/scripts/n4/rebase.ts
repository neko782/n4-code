#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - A CI build step; plain Node keeps it easy to audit.
// @effect-diagnostics globalConsole:off - Progress lines for the CI log.
/**
 * `node scripts/n4/rebase.ts [--onto <ref>] [--upstream <ref>] [--no-install]`: drops the generated
 * catalog commit, rebases the stack from its merge base with --upstream (upstream/main) onto --onto,
 * reinstalls and commits scripts/n4/i18n.ts's output on top. A conflict where N4 only added imports
 * is merged (mergeAddedImports); any other conflict aborts and exits 1.
 */ import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const GENERATED_SUBJECT = "chore(n4): regenerate translation catalogs";
const CATALOG_DIRS = ["web", "mobile", "desktop"].map((app) => `apps/${app}/src/i18n/translations`);

const SCRIPT = NodeURL.fileURLToPath(import.meta.url);
const ROOT = NodePath.resolve(NodePath.dirname(SCRIPT), "../..");

const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const run = (args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(process.execPath, args, { cwd: ROOT, stdio: "inherit" });

/** Turns every generated commit's `pick` into `drop` in a rebase todo list. */
export function dropGenerated(todo: string): string {
  return todo
    .split("\n")
    .map((line) =>
      /^pick [0-9a-f]+ /.test(line) && line.endsWith(` ${GENERATED_SUBJECT}`)
        ? line.replace(/^pick/, "drop")
        : line,
    )
    .join("\n");
}

const SINGLE_LINE_IMPORT = /^import [^\n]* from "[^"]+";$/;

/**
 * Merges one conflicted file whose N4 side differs from the base only by added single-line imports
 * (N4.md's first-line hooks) plus changes git merges cleanly. Upstream wins everywhere else; the
 * imports go back on top. Returns null when anything else conflicts.
 */
export function mergeAddedImports(base: string, upstream: string, n4: string): string | null {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n4-rebase-"));
  try {
    const file = (name: string, text: string) => {
      const path = NodePath.join(dir, name);
      NodeFS.writeFileSync(path, text);
      return path;
    };
    const basePath = file("base", base);
    const diff = NodeChildProcess.spawnSync(
      "git",
      ["diff", "--no-index", "--no-color", "-U0", basePath, file("n4", n4)],
      { encoding: "utf8" },
    ).stdout;
    const n4Lines = n4.split("\n");
    const added = new Set<number>();
    for (const [, start, count] of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
      for (let line = Number(start); line < Number(start) + Number(count ?? 1); line++) {
        if (SINGLE_LINE_IMPORT.test(n4Lines[line - 1] ?? "")) added.add(line - 1);
      }
    }
    if (added.size === 0) return null;
    const imports = [...added].map((index) => n4Lines[index]!);
    const withoutImports = n4Lines.filter((_, index) => !added.has(index)).join("\n");
    const merged = NodeChildProcess.spawnSync(
      "git",
      ["merge-file", "-p", file("upstream", upstream), basePath, file("rest", withoutImports)],
      { encoding: "utf8" },
    );
    if (merged.status !== 0) return null;
    const known = new Set(merged.stdout.split("\n"));
    const missing = imports.filter((line) => !known.has(line));
    return missing.length === 0 ? merged.stdout : `${missing.join("\n")}\n${merged.stdout}`;
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

/** Resolves every conflicted file with mergeAddedImports; false when one of them needs a human. */
function resolveImportConflicts(): boolean {
  const conflicts = tryGit(["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
  if (conflicts.length === 0) return false;
  const stage = (n: number, path: string) => tryGitRaw(["show", `:${n}:${path}`]);
  const merged = conflicts.map((path) => {
    const [base, upstream, n4] = [stage(1, path), stage(2, path), stage(3, path)];
    return base === null || upstream === null || n4 === null
      ? null
      : mergeAddedImports(base, upstream, n4);
  });
  if (merged.some((text) => text === null)) return false;
  conflicts.forEach((path, index) => {
    NodeFS.writeFileSync(NodePath.join(ROOT, path), merged[index]!);
    git(["add", "--", path]);
    console.log(`rebase: merged N4's imports into upstream's ${path}`);
  });
  return true;
}

function option(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

function rebase(args: ReadonlyArray<string>): void {
  const upstream = option(args, "--upstream") ?? "upstream/main";
  const onto = option(args, "--onto") ?? upstream;
  if (git(["status", "--porcelain", "--untracked-files=no"]) !== "") {
    throw new Error("rebase: commit or stash your changes first.");
  }
  const original = git(["rev-parse", "HEAD"]);
  const base = git(["merge-base", "HEAD", upstream]);
  console.log(`rebase: ${original.slice(0, 10)} from ${base.slice(0, 10)} onto ${onto}`);

  const quote = (value: string) => `"${value}"`;
  try {
    let step = () =>
      git(
        [
          "-c",
          "rebase.instructionFormat=%s",
          "rebase",
          "--interactive",
          "--empty=drop",
          "--onto",
          onto,
          base,
        ],
        { GIT_SEQUENCE_EDITOR: `${quote(process.execPath)} ${quote(SCRIPT)} --edit-todo` },
      );
    for (;;) {
      try {
        step();
        break;
      } catch (error) {
        if (!resolveImportConflicts()) throw error;
        step = () => git(["rebase", "--continue"], { GIT_EDITOR: "true" });
      }
    }
  } catch (error) {
    const stopped = tryGit(["rev-parse", "--verify", "--quiet", "REBASE_HEAD"]);
    const conflicts = tryGit(["diff", "--name-only", "--diff-filter=U"]);
    tryGit(["rebase", "--abort"]);
    const subject = stopped === "" ? "" : tryGit(["log", "-1", "--format=%s", stopped]);
    console.error(`rebase: conflict in ${stopped.slice(0, 10)} ${subject}`);
    for (const file of conflicts.split("\n").filter(Boolean)) console.error(`  ${file}`);
    console.error(String((error as { stderr?: unknown }).stderr ?? error));
    process.exit(1);
  }

  if (!args.includes("--no-install")) {
    const vitePlus = NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin"));
    run([vitePlus, "install", "--frozen-lockfile"]);
  }
  run([NodePath.join(ROOT, "scripts/n4/i18n.ts")]);
  const catalogs = CATALOG_DIRS.filter((dir) => NodeFS.existsSync(NodePath.join(ROOT, dir)));
  git(["add", "--", ...catalogs]);
  if (!succeeds(["diff", "--cached", "--quiet"])) {
    git([
      "commit",
      "--quiet",
      "-m",
      GENERATED_SUBJECT,
      "-m",
      "Generated by scripts/n4/i18n.ts. scripts/n4/rebase.ts drops and remakes it on every rebase.",
    ]);
  }
  console.log(`rebase: ${original.slice(0, 10)} -> ${git(["rev-parse", "HEAD"]).slice(0, 10)}`);
}

function tryGit(args: ReadonlyArray<string>): string {
  try {
    return git(args);
  } catch {
    return "";
  }
}

function tryGitRaw(args: ReadonlyArray<string>): string | null {
  const result = NodeChildProcess.spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  return result.status === 0 ? result.stdout : null;
}

function succeeds(args: ReadonlyArray<string>): boolean {
  try {
    git(args);
    return true;
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--edit-todo") {
    const todo = args[1]!;
    NodeFS.writeFileSync(todo, dropGenerated(NodeFS.readFileSync(todo, "utf8")));
  } else {
    rebase(args);
  }
}
