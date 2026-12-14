import { afterEach, describe, expect, it } from "@effect/vitest";

import { n4CapabilityOverrides } from "./capabilities.ts";

const original = process.env.N4_BUILD;

afterEach(() => {
  if (original === undefined) delete process.env.N4_BUILD;
  else process.env.N4_BUILD = original;
});

describe("n4CapabilityOverrides", () => {
  it("turns off the capabilities that reach T3's services in N4 builds", () => {
    process.env.N4_BUILD = "1";
    expect(n4CapabilityOverrides()).toEqual({
      triage: false,
      npmReleaseLookup: false,
      agentFeedback: false,
    });
  });

  it("changes nothing in upstream builds", () => {
    delete process.env.N4_BUILD;
    expect(n4CapabilityOverrides()).toEqual({});
  });
});
