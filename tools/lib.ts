// Shared code for materialize, export and bump. Plain Node (24+, type stripping), no dependencies.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const N4_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
export const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";
export const OVERLAY_SUBJECT = "n4: overlay + patches";
export const GENERATED_SUBJECT = "n4: generated";
/** Where materialize records the pin a tree was built on, for export and `i18n.ts collect`. */
export const PIN_REF = "refs/worktree/n4-pin";

/**
 * Files materialize regenerates instead of storing: the lockfile (`pnpm install`) and the
 * translation catalogs (`scripts/n4/i18n.ts`, which merges n4/i18n into `gt generate`'s output).
 */
export function isGenerated(path: string): boolean {
  return (
    path === "pnpm-lock.yaml" || /^apps\/[^/]+\/src\/i18n\/translations\/[^/]+\.json$/.test(path)
  );
}

export interface GitOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string | Buffer;
}

export function git(cwd: string, args: ReadonlyArray<string>, options: GitOptions = {}): string {
  return gitBuffer(cwd, args, options).toString("utf8").replace(/\n$/, "");
}

export function gitBuffer(cwd: string, args: ReadonlyArray<string>, options: GitOptions = {}): Buffer {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    env: { ...process.env, ...options.env },
    input: options.input,
    maxBuffer: 1 << 30,
  });
  if (result.status !== 0) {
    const stderr = result.stderr?.toString().trim();
    throw new Error(`git ${args.join(" ")} failed in ${cwd}${stderr ? `:\n${stderr}` : ""}`);
  }
  return result.stdout;
}

export function tryGit(cwd: string, args: ReadonlyArray<string>, options: GitOptions = {}) {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
    input: options.input as string | undefined,
    maxBuffer: 1 << 30,
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * Two pins share one overlay and patch set: `upstream.lock` (nightly, upstream main) holds a
 * commit, and `upstream-stable.lock` holds upstream's latest stable release as `<commit> <tag>`.
 * Patches are exported against the nightly pin and must also apply at the stable one.
 */
export type Channel = "nightly" | "stable";
export const LOCK_FILES: Readonly<Record<Channel, string>> = {
  nightly: "upstream.lock",
  stable: "upstream-stable.lock",
};

export interface LockEntry {
  readonly pin: string;
  readonly tag?: string;
}

export function parseChannel(value: string | undefined): Channel {
  if (value === undefined || value === "nightly") return "nightly";
  if (value === "stable") return "stable";
  throw new Error(`--channel must be stable or nightly, not ${value}`);
}

export function hasLock(n4Root: string, channel: Channel): boolean {
  return NodeFS.existsSync(NodePath.join(n4Root, LOCK_FILES[channel]));
}

/**
 * `patches-stable/<path>.patch` replaces `patches/<path>.patch` when materializing the stable pin,
 * for the rare upstream file that differs too much between the two pins for one patch to serve
 * both. One without a shared patch is a change only stable needs. An empty one means N4 changes
 * nothing there, because upstream added the file after its last stable release.
 * Export never writes it; `export.ts --stable-override <path>` does.
 */
export const STABLE_PATCHES_DIR = "patches-stable";

export function readLockEntry(n4Root: string, channel: Channel = "nightly"): LockEntry {
  const [pin = "", tag] = NodeFS.readFileSync(NodePath.join(n4Root, LOCK_FILES[channel]), "utf8").trim().split(/\s+/);
  return tag === undefined ? { pin } : { pin, tag };
}

export function readLock(n4Root: string, channel: Channel = "nightly"): string {
  return readLockEntry(n4Root, channel).pin;
}

export function writeLock(n4Root: string, pin: string, channel: Channel = "nightly", tag?: string): void {
  NodeFS.writeFileSync(NodePath.join(n4Root, LOCK_FILES[channel]), `${tag === undefined ? pin : `${pin} ${tag}`}\n`);
}

/** Upstream's newest stable release tag (`vX.Y.Z`, no prerelease part) among `git ls-remote` refs. */
export function newestStableTag(lsRemote: string): string | undefined {
  const tags = [...lsRemote.matchAll(/refs\/tags\/(v(\d+)\.(\d+)\.(\d+))$/gm)];
  tags.sort((a, b) => Number(a[2]) - Number(b[2]) || Number(a[3]) - Number(b[3]) || Number(a[4]) - Number(b[4]));
  return tags.at(-1)?.[1];
}

/**
 * Upstream's newest nightly release tag (`vX.Y.Z-nightly.YYYYMMDD.N`) in `git ls-remote --tags`
 * output, ordered by date and then run number.
 */
export function newestNightlyTag(lsRemote: string): string | undefined {
  const tags = [...lsRemote.matchAll(/refs\/tags\/(v\d+\.\d+\.\d+-nightly\.(\d{8})\.(\d+))$/gm)];
  tags.sort((a, b) => Number(a[2]) - Number(b[2]) || Number(a[3]) - Number(b[3]));
  return tags.at(-1)?.[1];
}

/** Every file under `dir`, as sorted `/`-separated paths relative to it. */
export function listFiles(dir: string): string[] {
  if (!NodeFS.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (relative: string) => {
    for (const entry of NodeFS.readdirSync(NodePath.join(dir, relative), { withFileTypes: true })) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else out.push(path);
    }
  };
  walk("");
  return out.sort();
}

function removeEmptyDirs(dir: string): void {
  if (!NodeFS.existsSync(dir)) return;
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirs(NodePath.join(dir, entry.name));
  }
  if (NodeFS.readdirSync(dir).length === 0) NodeFS.rmdirSync(dir);
}

// ---------------------------------------------------------------------------------------------
// Import auto-merge (ported from the old scripts/n4/rebase.ts)

const SINGLE_LINE_IMPORT = /^import [^\n]* from "[^"]+";$/;

/**
 * Merges one conflicted file whose N4 side differs from the base only by added single-line imports
 * (N4.md's first-line hooks) plus changes git merges cleanly. Upstream wins everywhere else; the
 * imports go back on top (below a shebang). Returns null when anything else conflicts.
 */
export function mergeAddedImports(base: string, upstream: string, n4: string): string | null {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n4-merge-"));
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
    if (missing.length === 0) return merged.stdout;
    // A shebang must stay on line 1, so the imports go right below one.
    const shebang = /^#![^\n]*\n/.exec(merged.stdout)?.[0] ?? "";
    return `${shebang}${missing.join("\n")}\n${merged.stdout.slice(shebang.length)}`;
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/**
 * Merges one conflicted package.json whose N4 side differs from the base only by added dependency
 * entries (such as `"@t3tools/n4-build": "workspace:*"`). Upstream's text wins; each entry goes
 * into its object in sorted order, as the formatter keeps it. Returns null when anything else differs.
 */
export function mergeAddedDependencies(base: string, upstream: string, n4: string): string | null {
  let parsed: [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
  try {
    parsed = [JSON.parse(base), JSON.parse(upstream), JSON.parse(n4)];
  } catch {
    return null;
  }
  const [baseJson, upstreamJson, n4Json] = parsed;
  const added: Array<[string, string, string]> = [];
  const stripped: Record<string, unknown> = { ...n4Json };
  for (const field of DEPENDENCY_FIELDS) {
    const mine = n4Json[field] as Record<string, unknown> | undefined;
    if (mine === undefined) continue;
    const theirs = (baseJson[field] ?? {}) as Record<string, unknown>;
    const kept: Record<string, unknown> = {};
    for (const [name, version] of Object.entries(mine)) {
      if (name in theirs) kept[name] = version;
      else if (typeof version === "string") added.push([field, name, version]);
      else return null;
    }
    if (baseJson[field] === undefined) delete stripped[field];
    else stripped[field] = kept;
  }
  // Key order aside, N4's side must equal the base once its added entries are gone.
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, inner]) => [key, canonical(inner)]),
          )
        : value;
  if (added.length === 0 || JSON.stringify(canonical(stripped)) !== JSON.stringify(canonical(baseJson))) return null;

  const lines = upstream.split("\n");
  for (const [field, name, version] of added) {
    const existing = (upstreamJson[field] as Record<string, unknown> | undefined)?.[name];
    if (existing !== undefined) {
      if (existing === version) continue;
      return null;
    }
    const open = lines.findIndex((line) => line === `  ${JSON.stringify(field)}: {`);
    if (open === -1) return null;
    const close = lines.findIndex((line, index) => index > open && /^ {2}\}/.test(line));
    if (close === -1) return null;
    const entry = `    ${JSON.stringify(name)}: ${JSON.stringify(version)}`;
    const keyOf = (line: string) => /^ {4}"((?:[^"\\]|\\.)*)":/.exec(line)?.[1];
    let at = close;
    for (let index = open + 1; index < close; index++) {
      const key = keyOf(lines[index]!);
      if (key === undefined) return null;
      if (name < key) {
        at = index;
        break;
      }
    }
    if (at === close && close > open + 1) {
      // Appending: the entry before it needs a comma, and the new last entry has none.
      lines[close - 1] = `${lines[close - 1]},`;
      lines.splice(close, 0, entry);
    } else {
      lines.splice(at, 0, at === close ? entry : `${entry},`);
    }
  }
  const merged = lines.join("\n");
  try {
    JSON.parse(merged);
  } catch {
    return null;
  }
  return merged;
}

// ---------------------------------------------------------------------------------------------
// Export

export interface ExportResult {
  readonly overlay: ReadonlyArray<string>;
  readonly patches: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<string>;
}

const DIFF_ARGS = [
  "-c",
  "core.quotePath=false",
  "diff",
  "--cached",
  "--full-index",
  "--binary",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--no-relative",
  "--diff-algorithm=myers",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "-U3",
];

/**
 * Writes `git diff <pin>` of `worktree` (committed, staged, unstaged and untracked, minus ignored
 * files) into `<out>/overlay` (paths new since the pin) and `<out>/patches` (one patch per changed
 * upstream path), dropping generated files and anything those dirs held before.
 */
/** The tree's whole change to `path` against `pin` (committed, staged and unstaged), as export writes patches. */
export function diffPath(worktree: string, pin: string, path: string): Buffer {
  const index = git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "n4-export.index"]);
  const env = { GIT_INDEX_FILE: index };
  try {
    git(worktree, ["read-tree", "HEAD"], { env });
    git(worktree, ["add", "-A", "--", `:(literal)${path}`], { env });
    return gitBuffer(worktree, [...DIFF_ARGS, pin, "--", `:(literal)${path}`], { env });
  } finally {
    NodeFS.rmSync(index, { force: true });
  }
}

export function exportTree(worktree: string, pin: string, out: string): ExportResult {
  if (!tryGit(worktree, ["merge-base", "--is-ancestor", pin, "HEAD"]).ok) {
    throw new Error(
      `export: ${worktree} is not based on ${pin.slice(0, 10)}. Materialize it at that pin, or pass --pin <the base it was built on>.`,
    );
  }
  const index = git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "n4-export.index"]);
  const env = { GIT_INDEX_FILE: index };
  try {
    git(worktree, ["read-tree", "HEAD"], { env });
    git(worktree, ["add", "-A", "--", "."], { env });
    const entries = gitBuffer(worktree, [...DIFF_ARGS.slice(0, 4), "--name-status", "--no-renames", "-z", pin], { env })
      .toString("utf8")
      .split("\0");
    const overlay = new Map<string, { mode: string; data: Buffer }>();
    const patches = new Map<string, Buffer>();
    const skipped: string[] = [];
    for (let i = 0; i + 1 < entries.length; i += 2) {
      const status = entries[i]!;
      const path = entries[i + 1]!;
      if (isGenerated(path)) {
        skipped.push(path);
        continue;
      }
      if (status === "A") {
        const [mode, oid] = git(worktree, ["ls-files", "-s", "--", `:(literal)${path}`], { env }).split(/\s+/);
        overlay.set(path, { mode: mode!, data: gitBuffer(worktree, ["cat-file", "blob", oid!]) });
      } else {
        patches.set(`${path}.patch`, gitBuffer(worktree, [...DIFF_ARGS, pin, "--", `:(literal)${path}`], { env }));
      }
    }
    syncDir(NodePath.join(out, "overlay"), overlay);
    syncDir(
      NodePath.join(out, "patches"),
      new Map([...patches].map(([path, data]) => [path, { mode: "100644", data }])),
    );
    return { overlay: [...overlay.keys()].sort(), patches: [...patches.keys()].sort(), skipped };
  } finally {
    NodeFS.rmSync(index, { force: true });
  }
}

function syncDir(dir: string, files: ReadonlyMap<string, { mode: string; data: Buffer }>): void {
  for (const path of listFiles(dir)) {
    if (!files.has(path)) NodeFS.rmSync(NodePath.join(dir, path));
  }
  for (const [path, { mode, data }] of files) {
    const target = NodePath.join(dir, path);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    if (mode === "120000") {
      NodeFS.rmSync(target, { force: true });
      NodeFS.symlinkSync(data.toString("utf8"), target);
      continue;
    }
    const current = NodeFS.existsSync(target) ? NodeFS.readFileSync(target) : undefined;
    if (current === undefined || !current.equals(data)) NodeFS.writeFileSync(target, data);
    NodeFS.chmodSync(target, mode === "100755" ? 0o755 : 0o644);
  }
  removeEmptyDirs(dir);
  NodeFS.mkdirSync(dir, { recursive: true });
}

// ---------------------------------------------------------------------------------------------
// Materialize

export interface MaterializeOptions {
  readonly dir: string;
  /** A commit (or a ref in the checkout, fetched from upstream when missing). Default: the channel's lock. */
  readonly pin?: string;
  /** Which lock gives the default pin. Default nightly (upstream.lock). */
  readonly channel?: Channel;
  readonly n4Root?: string;
  readonly reference?: string;
  readonly upstreamUrl?: string;
  /** Run `pnpm install` and scripts/n4/i18n.ts and commit their output. Default true. */
  readonly generate?: boolean;
  /** Discard uncommitted changes and unexported commits in an existing checkout. */
  readonly force?: boolean;
  readonly log?: (line: string) => void;
}

export interface PatchFailure {
  readonly patch: string;
  readonly reason: string;
}

/** Where a patch lives in n4-code: `patches/<patch>`, or its stable override. */
export const patchSource = (patch: string, overridden: ReadonlyArray<string> = []) =>
  `${overridden.includes(patch) ? STABLE_PATCHES_DIR : "patches"}/${patch}`;

export interface MaterializeResult {
  readonly pin: string;
  readonly head: string;
  readonly failures: ReadonlyArray<PatchFailure>;
  readonly merged: ReadonlyArray<string>;
  readonly importMerged: ReadonlyArray<string>;
  /** Patches taken from patches-stable/ (stable channel only). */
  readonly overridden: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

const commitEnv = (date: string): NodeJS.ProcessEnv => ({
  GIT_AUTHOR_NAME: "N4 materialize",
  GIT_AUTHOR_EMAIL: "materialize@n4.invalid",
  GIT_COMMITTER_NAME: "N4 materialize",
  GIT_COMMITTER_EMAIL: "materialize@n4.invalid",
  GIT_AUTHOR_DATE: date,
  GIT_COMMITTER_DATE: date,
});

const COMMIT = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify"];

/** Resolves `rev` to a commit in `dir`, fetching it from upstream when the checkout lacks it. */
export function resolvePin(dir: string, rev: string): string {
  const verify = () => tryGit(dir, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  let found = verify();
  if (!found.ok) {
    const branch = rev.replace(/^upstream\//, "");
    const fetch = /^[0-9a-f]{7,40}$/.test(rev) ? ["fetch", "-q", "upstream", rev] : ["fetch", "-q", "upstream", branch];
    tryGit(dir, fetch);
    found = verify();
    if (!found.ok && /^v\d/.test(rev)) {
      tryGit(dir, ["fetch", "-q", "--no-tags", "upstream", "tag", rev]);
      found = verify();
    }
    if (!found.ok && /^[0-9a-f]{7,40}$/.test(rev)) {
      tryGit(dir, ["fetch", "-q", "upstream"]);
      found = verify();
    }
  }
  if (!found.ok) throw new Error(`materialize: cannot find ${rev} in ${dir} or upstream`);
  return found.stdout.trim();
}

/** Clones or checks `options.dir`; true when it was just created. */
export function prepareCheckout(options: MaterializeOptions, log: (line: string) => void): boolean {
  const { dir } = options;
  const exists = NodeFS.existsSync(dir) && NodeFS.readdirSync(dir).length > 0;
  if (!exists) {
    if (options.reference) {
      // A worktree of the local clone: no download, and it works with shallow clones, which
      // `git clone --reference` refuses. The clone needs an `upstream` remote for fetches.
      const reference = NodePath.resolve(options.reference);
      if (!tryGit(reference, ["remote", "get-url", "upstream"]).ok) {
        throw new Error(`materialize: ${reference} has no "upstream" remote (${UPSTREAM_URL})`);
      }
      log(`materialize: adding a worktree of ${reference} at ${dir}`);
      git(reference, ["worktree", "add", "--quiet", "--detach", "--no-checkout", dir]);
      return true;
    }
    log(`materialize: cloning ${options.upstreamUrl ?? UPSTREAM_URL} into ${dir}`);
    git(process.cwd(), [
      "clone", "--quiet", "--no-checkout", "--filter=blob:none", "--origin", "upstream",
      options.upstreamUrl ?? UPSTREAM_URL, dir,
    ]);
    return true;
  }
  if (!tryGit(dir, ["rev-parse", "--git-dir"]).ok) {
    throw new Error(`materialize: ${dir} exists and is not a git checkout`);
  }
  if (options.force) return false;
  const dirty = git(dir, ["status", "--porcelain"]);
  if (dirty !== "") {
    throw new Error(
      `materialize: ${dir} has uncommitted changes. Export them first (node tools/export.ts ${dir}), or pass --force to discard them.\n${dirty}`,
    );
  }
  return false;
}

/** Refuses to drop commits in `dir` that materialize did not make (they may not be exported). */
function checkUnexported(dir: string, pin: string): void {
  if (!tryGit(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).ok) return;
  const recorded = tryGit(dir, ["rev-parse", "--verify", "--quiet", PIN_REF]).stdout.trim();
  const base = recorded !== "" ? recorded : tryGit(dir, ["merge-base", "HEAD", pin]).stdout.trim();
  const subjects =
    base === "" ? ["(unrelated history)"] : git(dir, ["log", "--format=%s", `${base}..HEAD`]).split("\n").filter(Boolean);
  const foreign = subjects.filter((s) => s !== OVERLAY_SUBJECT && s !== GENERATED_SUBJECT);
  if (foreign.length > 0) {
    throw new Error(
      `materialize: ${dir} has ${foreign.length} commit(s) materialize did not make (${foreign.slice(0, 3).join("; ")}). Export them first, or pass --force.`,
    );
  }
}

export function materialize(options: MaterializeOptions): MaterializeResult {
  const log = options.log ?? ((line: string) => console.log(line));
  const n4Root = options.n4Root ?? N4_ROOT;
  const dir = NodePath.resolve(options.dir);
  const fresh = prepareCheckout({ ...options, dir }, log);
  if (options.upstreamUrl) git(dir, ["remote", "set-url", "upstream", options.upstreamUrl]);
  const pin = resolvePin(dir, options.pin ?? readLock(n4Root, options.channel));
  if (!fresh && !options.force) checkUnexported(dir, pin);
  log(`materialize: ${dir} at ${pin.slice(0, 10)} ${git(dir, ["log", "-1", "--format=%s", pin])}`);

  tryGit(dir, ["merge", "--abort"]);
  git(dir, ["checkout", "--quiet", "--force", "--detach", pin]);
  git(dir, ["clean", "-fdq"]);

  const warnings: string[] = [];
  const overlayDir = NodePath.join(n4Root, "overlay");
  for (const path of listFiles(overlayDir)) {
    const source = NodePath.join(overlayDir, path);
    const target = NodePath.join(dir, path);
    if (NodeFS.existsSync(target) || NodeFS.lstatSync(target, { throwIfNoEntry: false })) {
      warnings.push(`upstream now has ${path}; the overlay copy replaces it (export will turn it into a patch)`);
      NodeFS.rmSync(target, { force: true, recursive: true });
    }
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    const stat = NodeFS.lstatSync(source);
    if (stat.isSymbolicLink()) NodeFS.symlinkSync(NodeFS.readlinkSync(source), target);
    else {
      NodeFS.copyFileSync(source, target);
      NodeFS.chmodSync(target, stat.mode & 0o111 ? 0o755 : 0o644);
    }
  }

  const failures: PatchFailure[] = [];
  const merged: string[] = [];
  const importMerged: string[] = [];
  const overridden: string[] = [];
  const patchDir = NodePath.join(n4Root, "patches");
  const stableDir = NodePath.join(n4Root, STABLE_PATCHES_DIR);
  const stablePatches = new Set(options.channel === "stable" ? listFiles(stableDir) : []);
  const patches = [...new Set([...listFiles(patchDir), ...stablePatches])].sort();
  for (const patch of patches.filter((path) => path.endsWith(".patch"))) {
    const path = patch.slice(0, -".patch".length);
    const override = stablePatches.has(patch);
    if (override) overridden.push(patch);
    const source = NodePath.join(override ? stableDir : patchDir, patch);
    if (override && NodeFS.statSync(source).size === 0) {
      // Only for a file the pin lacks: once stable has it, N4's change must not go missing.
      if (tryGit(dir, ["cat-file", "-e", `${pin}:${path}`]).ok) {
        failures.push({ patch, reason: `the empty override skips ${path}, which this pin now has; delete it or write a real one` });
      }
      continue;
    }
    const applied = tryGit(dir, ["apply", "--3way", "--whitespace=nowarn", source]);
    const output = `${applied.stdout}${applied.stderr}`.trim();
    if (applied.ok) {
      if (/three-way|3-way/i.test(output)) merged.push(path);
      continue;
    }
    const conflicted = git(dir, ["diff", "--name-only", "--diff-filter=U", "--", `:(literal)${path}`]) !== "";
    if (conflicted) {
      const stage = (n: number) => tryGit(dir, ["show", `:${n}:${path}`]);
      const [base, upstream, n4] = [stage(1), stage(2), stage(3)];
      const text =
        base.ok && upstream.ok && n4.ok
          ? path === "package.json" || path.endsWith("/package.json")
            ? mergeAddedDependencies(base.stdout, upstream.stdout, n4.stdout)
            : mergeAddedImports(base.stdout, upstream.stdout, n4.stdout)
          : null;
      if (text !== null) {
        NodeFS.writeFileSync(NodePath.join(dir, path), text);
        git(dir, ["add", "--", `:(literal)${path}`]);
        importMerged.push(path);
        continue;
      }
      const markers = (NodeFS.readFileSync(NodePath.join(dir, path), "utf8").match(/^<<<<<<< /gm) ?? []).length;
      const lines = NodeFS.readFileSync(NodePath.join(dir, path), "utf8")
        .split("\n")
        .flatMap((line, index) => (line.startsWith("<<<<<<< ") ? [index + 1] : []));
      failures.push({
        patch,
        reason: `3-way merge conflict: ${markers} conflicting hunk${markers === 1 ? "" : "s"} at line${lines.length === 1 ? "" : "s"} ${lines.join(", ")} (markers left in ${path})`,
      });
    } else {
      const reason = output
        .split("\n")
        .filter((line) => /error|does not exist|lacks|patch failed|does not apply/i.test(line))
        .join("; ");
      failures.push({ patch, reason: reason || output || "git apply failed" });
    }
  }

  const head = (): string => git(dir, ["rev-parse", "HEAD"]);
  if (failures.length > 0) {
    git(dir, ["update-ref", PIN_REF, pin]);
    return { pin, head: head(), failures, merged, importMerged, overridden, warnings };
  }

  const env = commitEnv(git(dir, ["log", "-1", "--format=%cI", pin]));
  git(dir, ["add", "-A", "--", "."]);
  git(dir, [...COMMIT, "--allow-empty", "-m", OVERLAY_SUBJECT], { env });

  if (options.generate !== false) {
    install(dir, log);
    if (NodeFS.existsSync(NodePath.join(dir, "scripts/n4/i18n.ts"))) {
      run(dir, process.execPath, ["scripts/n4/i18n.ts"], log);
    }
    const changed = git(dir, ["status", "--porcelain", "-z", "--untracked-files=all"])
      .split("\0")
      .filter(Boolean)
      .map((line) => line.slice(3));
    const generated = changed.filter(isGenerated);
    for (const path of changed.filter((p) => !isGenerated(p))) {
      warnings.push(`generation changed ${path}, which is not on the generated list; left uncommitted`);
    }
    if (generated.length > 0) {
      git(dir, ["add", "-A", "--", ...generated.map((p) => `:(literal)${p}`)]);
      git(dir, [...COMMIT, "-m", GENERATED_SUBJECT], { env });
    }
  }
  git(dir, ["update-ref", PIN_REF, pin]);
  return { pin, head: head(), failures, merged, importMerged, overridden, warnings };
}

function run(cwd: string, command: string, args: ReadonlyArray<string>, log: (line: string) => void): void {
  log(`materialize: ${NodePath.basename(command)} ${args.join(" ")}`);
  const result = NodeChildProcess.spawnSync(command, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });
  if (result.status !== 0) throw new Error(`materialize: ${command} ${args.join(" ")} exited ${result.status}`);
}

function onPath(name: string): boolean {
  return NodeChildProcess.spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0;
}

/** Regenerates the lockfile. pnpm when it is on PATH (local), else vp (CI's setup-vp). */
function install(dir: string, log: (line: string) => void): void {
  const args = ["install", "--no-frozen-lockfile", "--prefer-offline"];
  if (onPath("pnpm")) run(dir, "pnpm", args, log);
  else run(dir, "vp", args, log);
}

export function printMaterialize(result: MaterializeResult): void {
  for (const warning of result.warnings) console.warn(`materialize: warning: ${warning}`);
  for (const path of result.merged) console.log(`materialize: 3-way merged ${path}`);
  for (const path of result.importMerged) console.log(`materialize: merged N4's ${path.endsWith("package.json") ? "dependencies" : "imports"} into upstream's ${path}`);
  for (const patch of result.overridden) console.log(`materialize: stable pin uses ${STABLE_PATCHES_DIR}/${patch}`);
  for (const { patch, reason } of result.failures) {
    console.error(`materialize: FAILED ${patchSource(patch, result.overridden)}: ${reason}`);
  }
}

// ---------------------------------------------------------------------------------------------
// CLI helpers

export function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined) throw new Error(`missing value for ${name}`);
  args.splice(index, 2);
  return value;
}

export function flag(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}
