import { describe, expect, it } from "vite-plus/test";

// Upstream's own channel logic and version order, which N4 versions must satisfy unchanged.
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "../../shared/src/cliRelease.ts";
import { compareSemverVersions } from "../../shared/src/semver.ts";
import {
  compareVersions,
  n4ChannelOf,
  n4MobileBuildNumber,
  n4NightlyVersion,
  n4ReleaseUrls,
  n4StableVersion,
  N4_NIGHTLY_BUILD_BASE,
  newestRelease,
  offeredUpdate,
  parseChecksums,
  sideStoreSource,
} from "./release.ts";

const stable1 = n4StableVersion("v0.1.15", []);
const stable2 = n4StableVersion("v0.1.15", ["v0.1.14-n4.3", `v${stable1}`, "v0.1.15"]);
const stableNext = n4StableVersion("v0.1.16", [`v${stable1}`, `v${stable2}`]);
const nightlyA = n4NightlyVersion("0.1.15", "20261210", 7);
const nightlyB = n4NightlyVersion("0.1.15", "20261210", 8);
const nightlyC = n4NightlyVersion("0.1.16", "20261211", 9);

describe("N4 versions", () => {
  it("shapes stable and nightly versions", () => {
    expect(stable1).toBe("0.1.15-n4.1");
    expect(stable2).toBe("0.1.15-n4.2");
    expect(stableNext).toBe("0.1.16-n4.1");
    expect(nightlyA).toBe("0.1.16-nightly.20261210.4000007");
    expect(() => n4StableVersion("v0.1.15-nightly.20261210.1", [])).toThrow();
    expect(() => n4NightlyVersion("0.1.15", "2026-12-10", 1)).toThrow();
  });

  it("reads as the right channel to upstream's channel logic", () => {
    for (const version of [stable1, stable2, stableNext]) {
      expect(cliReleaseChannelOf(version)).toBe("stable");
      expect(desktopUpdateChannelOf(version)).toBe("latest");
      // scripts/build-desktop-artifact.ts resolveDesktopUpdateChannel / isDesktopPreviewVersion
      expect(/-nightly\.\d{8}\.\d+$/.test(version)).toBe(false);
      expect(/-pr\./.test(version) || /-preview\.\d{8}\.\d+$/.test(version)).toBe(false);
      expect(n4ChannelOf(version)).toBe("stable");
    }
    for (const version of [nightlyA, nightlyB, nightlyC]) {
      expect(cliReleaseChannelOf(version)).toBe("nightly");
      expect(desktopUpdateChannelOf(version)).toBe("nightly");
      expect(/-nightly\.\d{8}\.\d+$/.test(version)).toBe(true);
      expect(n4ChannelOf(`v${version}`)).toBe("nightly");
    }
  });

  it("never reads a T3 release as N4", () => {
    for (const t3 of [
      "0.1.15",
      "v0.1.15",
      "0.1.16-nightly.20261210.4580",
      "0.1.16-preview.20261210.12",
    ]) {
      expect(n4ChannelOf(t3)).toBeNull();
    }
    expect(N4_NIGHTLY_BUILD_BASE).toBeGreaterThan(1_000_000);
  });

  it("sorts like semver, including a second release on the same upstream", () => {
    const ordered = [stable1, stable2, "0.1.15", nightlyA, nightlyB, stableNext, nightlyC];
    // A T3 stable of the same core sorts after N4's (semver prereleases precede releases); the
    // two never meet because each updater reads only its own repository's releases.
    expect([...ordered].sort(compareVersions)).toEqual([
      stable1,
      stable2,
      "0.1.15",
      stableNext,
      nightlyA,
      nightlyB,
      nightlyC,
    ]);
    expect([...ordered].sort(compareVersions)).toEqual([...ordered].sort(compareSemverVersions));
    expect(compareVersions(stable2, stable1)).toBe(1);
    expect(compareVersions(stableNext, stable2)).toBe(1);
    expect(compareVersions(nightlyB, nightlyA)).toBe(1);
    expect(compareVersions(nightlyC, nightlyB)).toBe(1);
    expect(compareVersions(`v${stable1}`, stable1)).toBe(0);
  });

  it("numbers mobile builds so later builds install over earlier ones", () => {
    const a = n4MobileBuildNumber(Date.parse("2026-12-10T04:17:00Z"));
    const b = n4MobileBuildNumber(Date.parse("2026-12-10T04:18:00Z"));
    expect(b).toBe(a + 1);
    // Android's versionCode ceiling, about 4,000 years away.
    expect(n4MobileBuildNumber(Date.parse("2100-01-01T00:00:00Z"))).toBeLessThan(2_100_000_000);
  });
});

describe("release selection", () => {
  const release = (version: string, extra: { prerelease?: boolean; draft?: boolean } = {}) => ({
    tag_name: `v${version}`,
    prerelease: n4ChannelOf(version) === "nightly",
    ...extra,
  });
  const releases = [
    { tag_name: "update-feed", prerelease: true },
    release(nightlyB),
    release(stable2),
    release(nightlyC, { draft: true }),
    release(nightlyA),
    release(stable1),
    release("0.1.16-n4.1", { prerelease: true }),
  ];

  it("picks the newest published release per channel", () => {
    expect(newestRelease(releases, "stable")?.tag_name).toBe(`v${stable2}`);
    expect(newestRelease(releases, "nightly")?.tag_name).toBe(`v${nightlyB}`);
  });

  it("offers only newer builds on the running build's channel", () => {
    const built = releases.map((release) => ({
      ...release,
      assets: [{ name: "N4-Code.apk", browser_download_url: "" }],
    }));
    expect(offeredUpdate(stable1, built, ".apk")?.tag_name).toBe(`v${stable2}`);
    expect(offeredUpdate(stable2, built, ".apk")).toBeUndefined();
    expect(offeredUpdate(nightlyA, built, ".apk")?.tag_name).toBe(`v${nightlyB}`);
    expect(offeredUpdate("0.1.15", built, ".apk")).toBeUndefined();
    // The macOS files are not up yet.
    expect(offeredUpdate(stable1, built, ".dmg")).toBeUndefined();
  });
});

describe("feeds", () => {
  it("parses sha256sum output", () => {
    const sums = parseChecksums(
      `${"A".repeat(64)}  N4-Code-1.apk\n${"b".repeat(64)} *x y.ipa\n\njunk\n`,
    );
    expect(sums.get("N4-Code-1.apk")).toBe("a".repeat(64));
    expect(sums.get("x y.ipa")).toBe("b".repeat(64));
    expect(sums.size).toBe(2);
  });

  it("uses fixed source URLs per channel", () => {
    const urls = n4ReleaseUrls("o/r");
    expect(urls.sideStoreSource("stable")).toBe(
      "https://github.com/o/r/releases/latest/download/sidestore-stable.json",
    );
    expect(urls.sideStoreSource("nightly")).toBe(
      "https://github.com/o/r/releases/download/update-feed/sidestore-nightly.json",
    );
  });

  it("writes a valid AltStore/SideStore source", () => {
    const source = sideStoreSource({
      channel: "nightly",
      version: nightlyA,
      buildVersion: "1018017",
      date: "2026-12-10T04:17:00Z",
      downloadURL: `https://github.com/o/r/releases/download/v${nightlyA}/N4-Code-${nightlyA}.ipa`,
      size: 1234,
      sha256: "c".repeat(64),
      notes: "Notes",
      iconURL: "https://example.invalid/icon.png",
      repository: "o/r",
    });
    expectValidSource(source);
    expect(source.apps[0]!.versions[0]!.version).toBe("0.1.16");
    expect(source.sourceURL).toBe(n4ReleaseUrls("o/r").sideStoreSource("nightly"));
  });
});

/** The fields AltStore 2 and SideStore require of a source, per AltStore's source documentation. */
function expectValidSource(source: unknown) {
  const isString = (value: unknown) => typeof value === "string" && value.length > 0;
  const isUrl = (value: unknown) => isString(value) && /^https:\/\//.test(value as string);
  const s = source as Record<string, unknown>;
  expect(isString(s.name)).toBe(true);
  expect(isString(s.identifier)).toBe(true);
  expect(isUrl(s.sourceURL)).toBe(true);
  expect(Array.isArray(s.apps) && s.apps.length > 0).toBe(true);
  expect(Array.isArray(s.news)).toBe(true);
  for (const app of s.apps as Array<Record<string, unknown>>) {
    for (const key of ["name", "bundleIdentifier", "developerName", "localizedDescription"]) {
      expect(isString(app[key]), key).toBe(true);
    }
    expect(isUrl(app.iconURL)).toBe(true);
    expect(typeof app.appPermissions).toBe("object");
    expect(Array.isArray(app.versions) && app.versions.length > 0).toBe(true);
    for (const version of app.versions as Array<Record<string, unknown>>) {
      expect(version.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(version.buildVersion).toMatch(/^\d+$/);
      expect(Number.isNaN(Date.parse(version.date as string))).toBe(false);
      expect(isUrl(version.downloadURL)).toBe(true);
      expect(Number.isInteger(version.size)).toBe(true);
      expect(version.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(version.minOSVersion).toMatch(/^\d+\.\d+$/);
    }
  }
}
