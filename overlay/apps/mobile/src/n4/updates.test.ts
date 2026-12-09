import { n4NightlyVersion, n4StableVersion } from "@t3tools/n4-build/release";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("expo-secure-store", () => ({}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: vi.fn() },
  Platform: { OS: "android" },
}));
vi.mock("../components/ui/Dialog", () => ({}));

import { checkForN4Update, sha256OfChunks } from "./updates";

const REPO = "https://github.com/neko782/n4-code/releases/download";
const stable1 = n4StableVersion("v0.1.15", []);
const stable2 = n4StableVersion("v0.1.15", [`v${stable1}`]);
const nightly = n4NightlyVersion("0.1.15", "20261210", 7);
const release = (version: string, prerelease: boolean, assets: ReadonlyArray<string>) => ({
  tag_name: `v${version}`,
  prerelease,
  html_url: `https://github.com/neko782/n4-code/releases/tag/v${version}`,
  assets: assets.map((name) => ({ name, browser_download_url: `${REPO}/v${version}/${name}` })),
});
const releases = [
  release(nightly, true, [`N4-Code-${nightly}.apk`, "SHA256SUMS"]),
  release(stable2, false, [`N4-Code-${stable2}.apk`, `N4-Code-${stable2}.ipa`, "SHA256SUMS"]),
  release(stable1, false, [`N4-Code-${stable1}.apk`, "SHA256SUMS"]),
];
const fetchReleases = async (url: string) => {
  expect(url).toBe("https://api.github.com/repos/neko782/n4-code/releases?per_page=30");
  return releases;
};

describe("checkForN4Update", () => {
  it("offers Android the APK of the newer release on its channel, with its checksum file", async () => {
    expect(await checkForN4Update(stable1, "android", fetchReleases)).toEqual({
      version: stable2,
      pageUrl: `https://github.com/neko782/n4-code/releases/tag/v${stable2}`,
      apk: {
        name: `N4-Code-${stable2}.apk`,
        url: `${REPO}/v${stable2}/N4-Code-${stable2}.apk`,
        checksumsUrl: `${REPO}/v${stable2}/SHA256SUMS`,
      },
    });
  });

  it("only points iOS at the release page", async () => {
    expect(await checkForN4Update(stable1, "ios", fetchReleases)).toEqual({
      version: stable2,
      pageUrl: `https://github.com/neko782/n4-code/releases/tag/v${stable2}`,
    });
  });

  it("offers nothing to a current build or across channels", async () => {
    expect(await checkForN4Update(stable2, "android", fetchReleases)).toBeNull();
    expect(await checkForN4Update(nightly, "android", fetchReleases)).toBeNull();
  });

  it("does not offer an APK the release cannot vouch for", async () => {
    const unsigned = [release(stable2, false, [`N4-Code-${stable2}.apk`])];
    expect((await checkForN4Update(stable1, "android", async () => unsigned))?.apk).toBeUndefined();
  });

  it("fails on a response that is not a release list", async () => {
    await expect(
      checkForN4Update(stable1, "android", async () => ({ message: "API rate limit exceeded" })),
    ).rejects.toThrow("unexpected release list");
  });
});

describe("sha256OfChunks", () => {
  it("hashes a file read in chunks (FIPS 180-2 'abc' vector)", () => {
    const data = new TextEncoder().encode("abc");
    let offset = 0;
    const read = (length: number) => {
      const chunk = data.subarray(offset, offset + Math.min(length, 1));
      offset += chunk.byteLength;
      return chunk;
    };
    expect(sha256OfChunks(read)).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
