// node --test tools/
import * as assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { after, test } from "node:test";

import {
  diffPath,
  exportTree,
  git,
  listFiles,
  materialize,
  mergeAddedDependencies,
  mergeAddedImports,
  newestNightlyTag,
  newestStableTag,
  readLock,
  readLockEntry,
  writeLock,
} from "./lib.ts";

const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n4-tools-test-"));
after(() => NodeFS.rmSync(scratch, { recursive: true, force: true }));
const quiet = () => {};
const env = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
Object.assign(process.env, env);

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, path), text);
  }
}

function commit(root: string, message: string): string {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

function snapshot(root: string): Record<string, string> {
  return Object.fromEntries(
    listFiles(root).map((path) => [path, NodeFS.readFileSync(NodePath.join(root, path), "utf8")]),
  );
}

const APP = [
  'import { x } from "./x.ts";',
  "",
  "export function main() {",
  "  x();",
  "  return 1;",
  "}",
  "",
  "export const other = 2;",
  "",
].join("\n");

// A fake upstream with one source file, a lockfile and a catalog.
const upstream = NodePath.join(scratch, "upstream");
NodeFS.mkdirSync(upstream);
git(upstream, ["init", "-q", "-b", "main"]);
write(upstream, {
  "src/app.ts": APP,
  "src/keep.ts": "export const keep = true;\n",
  "pnpm-lock.yaml": "lockfileVersion: 9\n",
  "apps/web/src/i18n/translations/en.json": '{ "a": "A" }\n',
});
const pin = commit(upstream, "upstream base");

const n4 = NodePath.join(scratch, "n4-code");
NodeFS.mkdirSync(n4);
writeLock(n4, pin);

test("export splits a worktree into overlay and patches, skipping generated files", () => {
  const work = NodePath.join(scratch, "work");
  materialize({ dir: work, n4Root: n4, upstreamUrl: upstream, generate: false, log: quiet });
  write(work, {
    "src/app.ts": APP.replace('import { x }', 'import { n4 } from "./n4/hook.ts";\nimport { x }').replace(
      "  return 1;",
      "  n4();\n  return 1;",
    ),
    "src/n4/hook.ts": "export const n4 = () => {};\n",
    "pnpm-lock.yaml": "lockfileVersion: 9\nn4: true\n",
    "apps/web/src/i18n/translations/en.json": '{ "a": "A", "n4": "N4" }\n',
  });
  NodeFS.writeFileSync(NodePath.join(work, "src/n4/run.sh"), "#!/bin/sh\n", { mode: 0o755 });

  const result = exportTree(work, pin, n4);
  assert.deepEqual(result.overlay, ["src/n4/hook.ts", "src/n4/run.sh"]);
  assert.deepEqual(result.patches, ["src/app.ts.patch"]);
  assert.deepEqual(result.skipped.sort(), ["apps/web/src/i18n/translations/en.json", "pnpm-lock.yaml"]);
  assert.equal(NodeFS.statSync(NodePath.join(n4, "overlay/src/n4/run.sh")).mode & 0o111, 0o111);

  // A file gone from the worktree leaves the overlay too.
  NodeFS.rmSync(NodePath.join(work, "src/n4/run.sh"));
  assert.deepEqual(exportTree(work, pin, n4).overlay, ["src/n4/hook.ts"]);
});

test("materialize then export gives no diff, and materialize is idempotent", () => {
  const before = snapshot(n4);
  const dir = NodePath.join(scratch, "roundtrip");
  const first = materialize({ dir, n4Root: n4, upstreamUrl: upstream, generate: false, log: quiet });
  assert.deepEqual(first.failures, []);
  exportTree(dir, pin, n4);
  assert.deepEqual(snapshot(n4), before);
  const second = materialize({ dir, n4Root: n4, upstreamUrl: upstream, generate: false, log: quiet });
  assert.equal(second.head, first.head);
  assert.deepEqual(git(dir, ["log", "--format=%s", `${pin}..HEAD`]), "n4: overlay + patches");
});

test("materialize refuses to drop uncommitted work", () => {
  const dir = NodePath.join(scratch, "roundtrip");
  write(dir, { "src/n4/new.ts": "export {};\n" });
  assert.throws(
    () => materialize({ dir, n4Root: n4, upstreamUrl: upstream, generate: false, log: quiet }),
    /uncommitted changes/,
  );
  NodeFS.rmSync(NodePath.join(dir, "src/n4/new.ts"));
});

test("a conflict where N4 only added imports merges by itself", () => {
  // Upstream rewrites the import line N4's hook import sits on.
  write(upstream, { "src/app.ts": APP.replace('import { x } from "./x.ts";', 'import { x, y } from "./x.ts";') });
  const next = commit(upstream, "upstream edits the first import");
  const dir = NodePath.join(scratch, "imports");
  const result = materialize({ dir, n4Root: n4, pin: next, upstreamUrl: upstream, generate: false, log: quiet });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.importMerged, ["src/app.ts"]);
  const text = NodeFS.readFileSync(NodePath.join(dir, "src/app.ts"), "utf8");
  assert.match(text, /^import \{ n4 \} from "\.\/n4\/hook\.ts";\nimport \{ x, y \} from "\.\/x\.ts";/);
  assert.match(text, /  n4\(\);\n  return 1;/);
});

test("a real conflict names the patch and leaves the markers", () => {
  write(upstream, { "src/app.ts": APP.replace("  return 1;", "  return 3;") });
  const next = commit(upstream, "upstream edits the line N4 hooks after");
  const dir = NodePath.join(scratch, "conflict");
  const result = materialize({ dir, n4Root: n4, pin: next, upstreamUrl: upstream, generate: false, log: quiet });
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]!.patch, "src/app.ts.patch");
  assert.match(result.failures[0]!.reason, /3-way merge conflict: 1 conflicting hunk/);
  assert.match(NodeFS.readFileSync(NodePath.join(dir, "src/app.ts"), "utf8"), /^<<<<<<< /m);
  assert.equal(git(dir, ["rev-parse", "HEAD"]), next);
});

test("mergeAddedImports keeps upstream's side and puts N4's imports back on top", () => {
  const base = 'import { a } from "a";\nconst v = 1;\n';
  const up = 'import { a, b } from "a";\nconst v = 1;\n';
  const mine = 'import { n4 } from "n4";\nimport { a } from "a";\nconst v = 1;\n';
  assert.equal(mergeAddedImports(base, up, mine), 'import { n4 } from "n4";\nimport { a, b } from "a";\nconst v = 1;\n');
  assert.equal(mergeAddedImports(base, 'import { a } from "a";\nconst v = 2;\n', 'import { a } from "a";\nconst v = 3;\n'), null);
});

test("mergeAddedImports keeps a shebang upstream adds on line 1", () => {
  const base = 'import { a } from "a";\nconst v = 1;\n';
  const up = '#!/usr/bin/env node\nimport { a } from "a";\nconst v = 1;\n';
  const mine = 'import { n4 } from "n4";\nimport { a } from "a";\nconst v = 1;\n';
  assert.equal(
    mergeAddedImports(base, up, mine),
    '#!/usr/bin/env node\nimport { n4 } from "n4";\nimport { a } from "a";\nconst v = 1;\n',
  );
});

test("mergeAddedDependencies sorts N4's entries into upstream's package.json", () => {
  const base = '{\n  "name": "x",\n  "dependencies": {\n    "@a/b": "1",\n    "effect": "2"\n  }\n}\n';
  const up = '{\n  "name": "x",\n  "dependencies": {\n    "@a/b": "1",\n    "culori": "3",\n    "effect": "2"\n  }\n}\n';
  const mine = '{\n  "name": "x",\n  "dependencies": {\n    "@a/b": "1",\n    "@a/n4": "workspace:*",\n    "zz": "9",\n    "effect": "2"\n  }\n}\n';
  assert.equal(
    mergeAddedDependencies(base, up, mine),
    '{\n  "name": "x",\n  "dependencies": {\n    "@a/b": "1",\n    "@a/n4": "workspace:*",\n    "culori": "3",\n    "effect": "2",\n    "zz": "9"\n  }\n}\n',
  );
  // Anything beyond added entries is a real conflict.
  assert.equal(mergeAddedDependencies(base, up, mine.replace('"name": "x"', '"name": "y"')), null);
  assert.equal(mergeAddedDependencies(base, up, mine.replace('"effect": "2"', '"effect": "3"')), null);
  // Upstream adding the same entry is fine; a different version is not.
  assert.equal(mergeAddedDependencies(base, up.replace('"culori"', '"zz": "9",\n    "culori"'), base.replace('"effect"', '"zz": "9",\n    "effect"'))?.includes('"zz": "9"'), true);
  assert.equal(mergeAddedDependencies(base, up.replace('"culori"', '"zz": "8",\n    "culori"'), base.replace('"effect"', '"zz": "9",\n    "effect"')), null);
});

test("the stable lock holds a commit and its tag; materialize --channel stable uses it", () => {
  const stableRoot = NodePath.join(scratch, "n4-stable");
  NodeFS.mkdirSync(stableRoot);
  writeLock(stableRoot, pin);
  writeLock(stableRoot, pin, "stable", "v0.1.15");
  assert.equal(NodeFS.readFileSync(NodePath.join(stableRoot, "upstream-stable.lock"), "utf8"), `${pin} v0.1.15\n`);
  assert.deepEqual(readLockEntry(stableRoot, "stable"), { pin, tag: "v0.1.15" });
  assert.deepEqual(readLockEntry(stableRoot), { pin });
  assert.equal(readLock(stableRoot, "stable"), pin);
  const dir = NodePath.join(scratch, "stable-tree");
  const result = materialize({ dir, n4Root: stableRoot, channel: "stable", upstreamUrl: upstream, generate: false, log: quiet });
  assert.equal(result.pin, pin);
});

test("newestStableTag picks the highest vX.Y.Z and skips prereleases", () => {
  const refs = [
    "a\trefs/tags/v0.1.9",
    "b\trefs/tags/v0.1.15",
    "c\trefs/tags/v0.1.16-nightly.20261210.5900",
    "d\trefs/tags/v0.1.10",
    "e\trefs/tags/v0.1.15^{}",
    "f\trefs/tags/desktop-v9.0.0",
  ].join("\n");
  assert.equal(newestStableTag(refs), "v0.1.15");
  assert.equal(newestStableTag(""), undefined);
});

test("newestNightlyTag picks the latest date, then the highest run number", () => {
  const refs = [
    "a\trefs/tags/v0.1.17-nightly.20261214.6233",
    "b\trefs/tags/v0.1.17-nightly.20261214.6235",
    "c\trefs/tags/v0.1.16-nightly.20261209.900",
    "d\trefs/tags/v0.1.17-nightly.20261213.9999",
    "e\trefs/tags/v0.1.17-nightly.20261214.6235^{}",
    "f\trefs/tags/v0.1.16",
  ].join("\n");
  assert.equal(newestNightlyTag(refs), "v0.1.17-nightly.20261214.6235");
  assert.equal(newestNightlyTag("x\trefs/tags/v0.1.16"), undefined);
});

test("a stable override replaces a patch the stable pin cannot take, only on the stable channel", () => {
  write(upstream, { "src/app.ts": APP.replace("  return 1;", "  return 4;") });
  const stablePin = commit(upstream, "an older upstream release");
  const root = NodePath.join(scratch, "n4-override");
  NodeFS.cpSync(n4, root, { recursive: true });
  writeLock(root, stablePin, "stable", "v9.9.9");
  const dir = NodePath.join(scratch, "override-tree");
  const failed = materialize({ dir, n4Root: root, channel: "stable", upstreamUrl: upstream, generate: false, log: quiet });
  assert.deepEqual(failed.failures.map((f) => f.patch), ["src/app.ts.patch"]);
  // Resolve by hand at the stable pin, then record it as the override.
  write(dir, { "src/app.ts": APP.replace("  return 1;", "  return 4;").replace('import { x }', 'import { n4 } from "./n4/hook.ts";\nimport { x }') });
  const override = NodePath.join(root, "patches-stable/src/app.ts.patch");
  NodeFS.mkdirSync(NodePath.dirname(override), { recursive: true });
  NodeFS.writeFileSync(override, diffPath(dir, stablePin, "src/app.ts"));
  const ok = materialize({ dir, n4Root: root, channel: "stable", upstreamUrl: upstream, generate: false, force: true, log: quiet });
  assert.deepEqual(ok.failures, []);
  assert.deepEqual(ok.overridden, ["src/app.ts.patch"]);
  assert.match(NodeFS.readFileSync(NodePath.join(dir, "src/app.ts"), "utf8"), /^import \{ n4 \}.*\n[\s\S]*return 4;/);
  // The nightly channel never reads the override.
  const nightly = materialize({ dir, n4Root: root, upstreamUrl: upstream, generate: false, force: true, log: quiet });
  assert.deepEqual(nightly.overridden, []);
});

test("a stable-only patch applies, and an empty override skips a file only while stable lacks it", () => {
  const root = NodePath.join(scratch, "n4-stable-only");
  NodeFS.cpSync(n4, root, { recursive: true });
  write(upstream, { "src/app.ts": APP, "src/stable.ts": "export const a = 1;\n" });
  const stablePin = commit(upstream, "a release before upstream added src/late.ts");
  write(upstream, { "src/late.ts": "export const late = 1;\n" });
  const laterPin = commit(upstream, "a release with src/late.ts");
  writeLock(root, stablePin, "stable", "v9.9.8");
  const dir = NodePath.join(scratch, "stable-only-tree");
  const run = (pin: string, channel: "stable" | "nightly") =>
    materialize({ dir, n4Root: root, channel, pin, upstreamUrl: upstream, generate: false, force: true, log: quiet });
  run(stablePin, "nightly");
  write(dir, { "src/stable.ts": "export const a = 2;\n" });
  write(root, { "patches-stable/src/stable.ts.patch": diffPath(dir, stablePin, "src/stable.ts").toString("utf8") });
  run(laterPin, "nightly");
  write(dir, { "src/late.ts": "export const late = 2;\n" });
  write(root, { "patches/src/late.ts.patch": diffPath(dir, laterPin, "src/late.ts").toString("utf8") });

  assert.deepEqual(run(stablePin, "stable").failures.map((f) => f.patch), ["src/late.ts.patch"]);
  write(root, { "patches-stable/src/late.ts.patch": "" });
  const ok = run(stablePin, "stable");
  assert.deepEqual(ok.failures, []);
  assert.deepEqual(ok.overridden, ["src/late.ts.patch", "src/stable.ts.patch"]);
  assert.equal(NodeFS.readFileSync(NodePath.join(dir, "src/stable.ts"), "utf8"), "export const a = 2;\n");

  assert.match(run(laterPin, "stable").failures[0]?.reason ?? "", /empty override skips src\/late\.ts/);
  assert.deepEqual(run(laterPin, "nightly").failures, []);
  assert.equal(NodeFS.readFileSync(NodePath.join(dir, "src/stable.ts"), "utf8"), "export const a = 1;\n");
});
