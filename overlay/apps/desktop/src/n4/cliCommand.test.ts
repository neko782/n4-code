import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { n4FirstLaunchCliInstall } from "./cliCommand.ts";

const previous = process.env.N4_BUILD;
afterEach(() => {
  if (previous === undefined) delete process.env.N4_BUILD;
  else process.env.N4_BUILD = previous;
});

const installsOnFirstLaunch = Effect.gen(function* () {
  let installs = 0;
  yield* n4FirstLaunchCliInstall(Effect.sync(() => void installs++));
  return installs;
});

describe("n4FirstLaunchCliInstall", () => {
  it.effect("installs nothing on an N4 build's first launch", () => {
    process.env.N4_BUILD = "1";
    return installsOnFirstLaunch.pipe(Effect.map((installs) => expect(installs).toBe(0)));
  });

  it.effect("leaves upstream's first-launch install alone otherwise", () => {
    delete process.env.N4_BUILD;
    return installsOnFirstLaunch.pipe(Effect.map((installs) => expect(installs).toBe(1)));
  });
});
