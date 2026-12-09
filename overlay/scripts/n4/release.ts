#!/usr/bin/env node
// Release helpers for n4-code's workflows. Plain Node 24, no install needed: CI runs it straight
// from n4-code's overlay/ as well as from a materialized tree.
//
//   node scripts/n4/release.ts nightly-version --date YYYYMMDD --run N [--desktop-package <path>]
//   node scripts/n4/release.ts stable-version --upstream-tag vX.Y.Z [--tags-file <file>]
//   node scripts/n4/release.ts mobile-build-number [--at <ISO date>]
//   node scripts/n4/release.ts sidestore --channel C --version V --build-number N --ipa <file>
//       --download-url <url> --icon-url <url> [--notes-file <file>] [--repository o/r] --out <file>
//   node scripts/n4/release.ts prune --keep N < releases.json   (prints nightly tags to delete)
//   node scripts/n4/release.ts previous --channel C --before V < releases.json
//
// releases.json is `gh release list --json tagName` output.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  compareVersions,
  n4ChannelOf,
  n4MobileBuildNumber,
  n4NightlyVersion,
  n4StableVersion,
  sideStoreSource,
  type N4Channel,
} from "../../packages/n4-build/src/release.ts";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");

function option(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

function required(args: ReadonlyArray<string>, name: string): string {
  const value = option(args, name);
  if (value === undefined || value === "") throw new Error(`missing ${name}`);
  return value;
}

/** Nightly tags beyond the newest `keep`, oldest last; `update-feed` and stables never appear. */
export function nightlyTagsToPrune(
  releases: ReadonlyArray<{ readonly tagName: string }>,
  keep: number,
): string[] {
  return releases
    .map((release) => release.tagName)
    .filter((tag) => n4ChannelOf(tag) === "nightly")
    .sort((a, b) => compareVersions(b, a))
    .slice(keep);
}

/** The newest tag on `channel` older than `before`, for release notes; "" when there is none. */
export function previousTag(
  releases: ReadonlyArray<{ readonly tagName: string }>,
  channel: N4Channel,
  before: string,
): string {
  return (
    releases
      .map((release) => release.tagName)
      .filter((tag) => n4ChannelOf(tag) === channel && compareVersions(tag, before) < 0)
      .sort((a, b) => compareVersions(b, a))[0] ?? ""
  );
}

function main(argv: ReadonlyArray<string>): string {
  const [command, ...args] = argv;
  switch (command) {
    case "nightly-version": {
      const packagePath =
        option(args, "--desktop-package") ?? NodePath.join(root, "apps/desktop/package.json");
      const { version } = JSON.parse(NodeFS.readFileSync(packagePath, "utf8")) as { version: string };
      return n4NightlyVersion(version, required(args, "--date"), Number(required(args, "--run")));
    }
    case "stable-version": {
      const file = option(args, "--tags-file");
      const tags = file === undefined ? [] : NodeFS.readFileSync(file, "utf8").split(/\s+/).filter(Boolean);
      return n4StableVersion(required(args, "--upstream-tag"), tags);
    }
    case "mobile-build-number": {
      const at = option(args, "--at");
      return String(n4MobileBuildNumber(at === undefined ? new Date() : new Date(at)));
    }
    case "sidestore": {
      const channel = required(args, "--channel");
      if (channel !== "stable" && channel !== "nightly") throw new Error(`bad channel ${channel}`);
      const ipa = NodeFS.readFileSync(required(args, "--ipa"));
      const notesFile = option(args, "--notes-file");
      const source = sideStoreSource({
        channel: channel as N4Channel,
        version: required(args, "--version"),
        buildVersion: required(args, "--build-number"),
        date: option(args, "--date") ?? new Date().toISOString(),
        downloadURL: required(args, "--download-url"),
        size: ipa.byteLength,
        sha256: NodeCrypto.createHash("sha256").update(ipa).digest("hex"),
        notes: notesFile === undefined ? "" : NodeFS.readFileSync(notesFile, "utf8").slice(0, 4000),
        iconURL: required(args, "--icon-url"),
        repository: option(args, "--repository"),
      });
      NodeFS.writeFileSync(required(args, "--out"), `${JSON.stringify(source, null, 2)}\n`);
      return required(args, "--out");
    }
    case "prune": {
      const releases = JSON.parse(NodeFS.readFileSync(0, "utf8")) as Array<{ tagName: string }>;
      return nightlyTagsToPrune(releases, Number(required(args, "--keep"))).join("\n");
    }
    case "previous": {
      const channel = required(args, "--channel");
      if (channel !== "stable" && channel !== "nightly") throw new Error(`bad channel ${channel}`);
      const releases = JSON.parse(NodeFS.readFileSync(0, "utf8")) as Array<{ tagName: string }>;
      return previousTag(releases, channel, required(args, "--before"));
    }
    default:
      throw new Error(`unknown command ${command ?? "(none)"}`);
  }
}

if (process.argv[1] !== undefined && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const output = main(process.argv.slice(2));
    if (output !== "") console.log(output);
  } catch (error) {
    console.error(`release.ts: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}
