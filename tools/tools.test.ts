// node --test tools/
import * as assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { after, test } from "node:test";

import { exportTree, git, listFiles, materialize, mergeAddedImports, writeLock } from "./lib.ts";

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
