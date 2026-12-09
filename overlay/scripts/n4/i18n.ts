#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - A CI build step; plain Node keeps it easy to audit.
// @effect-diagnostics globalConsole:off - Progress lines for the CI log.
/**
 * Merges N4's translations (n4/i18n/<app>/<locale>.json) into freshly generated GT catalogs, which
 * N4 never stores: upstream rewrites them daily. n4-code's materialize runs it and commits the output.
 * `node scripts/n4/i18n.ts collect [ref]` writes n4/i18n from catalog keys missing at ref (default:
 * the pin this tree was materialized at).
 */ import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

type Catalog = Record<string, unknown>;
type Catalogs = ReadonlyMap<string, Catalog>;

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const N4_DIR = "n4/i18n";
const APPS = ["web", "mobile", "desktop"];
const catalogDir = (app: string) => `apps/${app}/src/i18n/translations`;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function readCatalogs(dir: string): Map<string, Catalog> {
  const path = NodePath.join(ROOT, dir);
  if (!NodeFS.existsSync(path)) return new Map();
  return new Map(
    NodeFS.readdirSync(path)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => [name, JSON.parse(NodeFS.readFileSync(NodePath.join(path, name), "utf8"))]),
  );
}

function readCatalogsAt(ref: string, dir: string): Map<string, Catalog> {
  const names = git(["ls-tree", "--name-only", `${ref}:${dir}`]).split("\n");
  return new Map(
    names
      .filter((name) => name.endsWith(".json"))
      .map((name) => [name, JSON.parse(git(["show", `${ref}:${dir}/${name}`]))]),
  );
}

const git = (args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 });

/**
 * Keeps `before`'s key order so a merge appends instead of reordering upstream's catalog, and
 * appends N4's keys in n4/i18n order so a rerun reproduces the same file.
 */
function ordered(
  before: Catalog | undefined,
  after: Catalog,
  rank: (key: string) => number,
): Catalog {
  const result: Catalog = {};
  for (const key of Object.keys(before ?? {})) if (key in after) result[key] = after[key];
  const added = Object.keys(after).filter((key) => !(key in result));
  for (const key of added.toSorted((a, b) => rank(a) - rank(b))) result[key] = after[key];
  return result;
}

export interface MergeResult {
  readonly catalogs: Map<string, Catalog>;
  /** N4 entries no catalog key uses: the source string changed or upstream now owns it. */
  readonly unused: ReadonlyArray<string>;
  /** Per locale file, keys new in this merge that still hold their English seed. */
  readonly untranslated: ReadonlyMap<string, ReadonlyArray<string>>;
}

/**
 * Merges N4's translations into one app's freshly generated catalogs. A key matches by GT hash;
 * a key `gt generate` just added also matches by its English, which survives a GT hash change.
 */
export function mergeCatalogs(input: {
  readonly before: Catalogs;
  readonly after: Catalogs;
  readonly n4: Catalogs;
}): MergeResult {
  const englishBefore = input.before.get("en.json") ?? {};
  const englishAfter = input.after.get("en.json") ?? {};
  const n4English = input.n4.get("en.json") ?? {};
  const n4KeyByEnglish = new Map(
    Object.entries(n4English).map(([key, english]) => [JSON.stringify(english), key]),
  );
  const n4KeyFor = new Map<string, string>();
  for (const [key, english] of Object.entries(englishAfter)) {
    const n4Key =
      key in n4English
        ? key
        : key in englishBefore
          ? undefined
          : n4KeyByEnglish.get(JSON.stringify(english));
    if (n4Key !== undefined) n4KeyFor.set(key, n4Key);
  }
  const used = new Set(n4KeyFor.values());
  const n4Order = new Map(Object.keys(n4English).map((key, index) => [key, index]));
  const rank = (key: string) => n4Order.get(n4KeyFor.get(key) ?? "") ?? n4Order.size;

  const catalogs = new Map<string, Catalog>();
  const untranslated = new Map<string, ReadonlyArray<string>>();
  for (const [name, generated] of input.after) {
    const catalog = ordered(input.before.get(name), generated, rank);
    const translations = name === "en.json" ? undefined : (input.n4.get(name) ?? {});
    const missing: string[] = [];
    if (translations !== undefined) {
      for (const key of Object.keys(catalog)) {
        const n4Key = n4KeyFor.get(key);
        if (n4Key !== undefined && n4Key in translations) catalog[key] = translations[n4Key];
        else if (!(key in englishBefore) && same(catalog[key], englishAfter[key]))
          missing.push(key);
      }
    }
    catalogs.set(name, catalog);
    if (missing.length > 0) untranslated.set(name, missing);
  }
  return {
    catalogs,
    unused: Object.keys(n4English).filter((key) => !used.has(key)),
    untranslated,
  };
}

/** Splits an app's catalogs into the keys `base` lacks: N4's strings. */
export function collectN4(input: {
  readonly base: Catalogs;
  readonly current: Catalogs;
}): Map<string, Catalog> {
  const baseEnglish = input.base.get("en.json") ?? {};
  const keys = Object.keys(input.current.get("en.json") ?? {}).filter(
    (key) => !(key in baseEnglish),
  );
  const result = new Map<string, Catalog>();
  if (keys.length === 0) return result;
  for (const [name, catalog] of input.current) {
    const entries = keys.filter((key) => key in catalog).map((key) => [key, catalog[key]]);
    result.set(name, Object.fromEntries(entries));
  }
  return result;
}

function writeCatalogs(dir: string, catalogs: Catalogs, previous: Catalogs): string[] {
  NodeFS.mkdirSync(NodePath.join(ROOT, dir), { recursive: true });
  const written: string[] = [];
  for (const [name, catalog] of catalogs) {
    if (previous.has(name) && JSON.stringify(previous.get(name)) === JSON.stringify(catalog)) {
      continue;
    }
    const file = `${dir}/${name}`;
    NodeFS.writeFileSync(NodePath.join(ROOT, file), `${JSON.stringify(catalog, null, 2)}\n`);
    written.push(file);
  }
  return written;
}

function format(files: ReadonlyArray<string>): void {
  if (files.length === 0) return;
  const vitePlus = NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin"));
  NodeChildProcess.execFileSync(process.execPath, [vitePlus, "fmt", ...files], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function merge(): void {
  const apps = APPS.filter((app) => NodeFS.existsSync(NodePath.join(ROOT, N4_DIR, app)));
  const written: string[] = [];
  for (const app of apps) {
    const before = readCatalogs(catalogDir(app));
    // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
    NodeChildProcess.execFileSync(process.execPath, ["node_modules/gt/bin/main.js", "generate"], {
      cwd: NodePath.join(ROOT, "apps", app),
      stdio: ["ignore", "ignore", "inherit"],
    });
    const after = readCatalogs(catalogDir(app));
    const result = mergeCatalogs({ before, after, n4: readCatalogs(`${N4_DIR}/${app}`) });
    written.push(...writeCatalogs(catalogDir(app), result.catalogs, before));
    const n4Keys = Object.keys(readCatalogs(`${N4_DIR}/${app}`).get("en.json") ?? {}).length;
    console.log(`i18n: ${app}: ${n4Keys - result.unused.length}/${n4Keys} N4 strings merged`);
    for (const key of result.unused) console.warn(`i18n: ${app}: unused N4 entry ${key}`);
    for (const [name, keys] of result.untranslated) {
      console.warn(
        `i18n: ${app}/${name}: ${keys.length} new keys untranslated: ${keys.join(", ")}`,
      );
    }
  }
  format(written);
  console.log(`i18n: wrote ${written.length} catalogs`);
}

function collect(ref: string): void {
  const written: string[] = [];
  for (const app of APPS) {
    const dir = `${N4_DIR}/${app}`;
    const n4 = collectN4({
      base: readCatalogsAt(ref, catalogDir(app)),
      current: readCatalogs(catalogDir(app)),
    });
    const previous = readCatalogs(dir);
    if (n4.size === 0) {
      NodeFS.rmSync(NodePath.join(ROOT, dir), { recursive: true, force: true });
      continue;
    }
    for (const name of previous.keys()) {
      if (!n4.has(name)) NodeFS.rmSync(NodePath.join(ROOT, dir, name));
    }
    written.push(...writeCatalogs(dir, n4, previous));
    console.log(`i18n: ${app}: ${Object.keys(n4.get("en.json") ?? {}).length} N4 strings`);
  }
  format(written);
}

/** The upstream commit materialize built this tree on, else the merge base with upstream/main. */
function pin(): string {
  try {
    return git(["rev-parse", "--verify", "--quiet", "refs/worktree/n4-pin"]).trim();
  } catch {
    return git(["merge-base", "HEAD", "upstream/main"]).trim();
  }
}

if (import.meta.main) {
  const [command, ref] = process.argv.slice(2);
  if (command === undefined) merge();
  else if (command === "collect") {
    collect(ref ?? pin());
  } else {
    throw new Error(`i18n: unknown command ${command}`);
  }
}
