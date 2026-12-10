import { afterEach, describe, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("N4 desktop origin", () => {
  // The N4 hosted URL uses the app's own scheme, which is the desktop window's origin.
  it("is never taken for the hosted static app", async () => {
    vi.stubEnv("N4_BUILD", "1");
    vi.resetModules();
    const { DEFAULT_HOSTED_APP_URL } = await import("@t3tools/shared/connectAuth");
    const { isHostedStaticApp } = await import("../hostedPairing");
    expect(isHostedStaticApp(new URL(`${DEFAULT_HOSTED_APP_URL}/`))).toBe(false);
  });
});
