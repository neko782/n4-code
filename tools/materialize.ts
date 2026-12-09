#!/usr/bin/env node
// node tools/materialize.ts <dir> [--pin <rev> | --channel stable] [--reference <t3code clone>] [--no-generate] [--force]
//
// Builds a real upstream checkout at upstream.lock's pin (or upstream-stable.lock's, or --pin) in <dir>, copies overlay/ in,
// applies patches/ with `git apply --3way`, regenerates the lockfile and translation catalogs, and
// commits "n4: overlay + patches" and "n4: generated" on a detached HEAD. Rerunning gives the same commits.
import { flag, materialize, option, parseChannel, printMaterialize } from "./lib.ts";

const args = process.argv.slice(2);
const pin = option(args, "--pin");
const channel = parseChannel(option(args, "--channel"));
const reference = option(args, "--reference");
const upstreamUrl = option(args, "--upstream-url");
const generate = !flag(args, "--no-generate");
const force = flag(args, "--force");
const [dir, ...rest] = args;
if (dir === undefined || rest.length > 0) {
  console.error(
    "usage: node tools/materialize.ts <dir> [--pin <rev> | --channel stable] [--reference <t3code clone>] [--no-generate] [--force]",
  );
  process.exit(2);
}

const result = materialize({ dir, pin, channel, reference, upstreamUrl, generate, force });
printMaterialize(result);
if (result.failures.length > 0) {
  console.error(
    `materialize: ${result.failures.length} patch(es) failed at ${result.pin.slice(0, 10)}; nothing was committed. Resolve in ${dir}, then export with --pin ${result.pin.slice(0, 10)}.`,
  );
  process.exit(1);
}
console.log(`materialize: ${dir} is at ${result.head.slice(0, 10)} (pin ${result.pin.slice(0, 10)})`);
