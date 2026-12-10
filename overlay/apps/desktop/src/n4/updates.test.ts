import * as NodeModule from "node:module";

import { n4NightlyVersion, n4StableVersion } from "@t3tools/n4-build/release";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider.js";
import { describe, expect, it } from "vite-plus/test";

import { findManualUpdate } from "./updates.ts";

type ProviderArgs = ConstructorParameters<typeof GitHubProvider>;

// electron-updater's own dependency, which apps/desktop does not declare.
const semver = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("electron-updater"),
)("semver") as {
  parse: (version: string) => ProviderArgs[1]["currentVersion"];
  gt: (a: string, b: string) => boolean;
};

const REPO = "/neko782/n4-code";
const stable1 = n4StableVersion("v0.1.15", []);
const stable2 = n4StableVersion("v0.1.15", [`v${stable1}`]);
const nightlyA = n4NightlyVersion("0.1.15", "20261210", 7);
const nightlyB = n4NightlyVersion("0.1.15", "20261211", 8);

const atomFeed = (tags: ReadonlyArray<string>) =>
  `<feed xmlns="http://www.w3.org/2005/Atom">${tags
    .map(
      (tag) =>
        `<entry><link rel="alternate" type="text/html" href="https://github.com${REPO}/releases/tag/${tag}"/><title>${tag}</title><content type="html">${tag} notes</content></entry>`,
    )
    .join("")}</feed>`;

/**
 * What upstream's updater (electron-updater's GitHubProvider with upstream's patch, configured as
 * DesktopUpdates.applyAutoUpdaterChannel does) offers an N4 build from N4's release layout: stable
 * releases marked latest, nightly prereleases, and the `update-feed` release's nightly.json.
 */
const offered = async (channel: "latest" | "nightly", currentVersion: string) => {
  const requested: string[] = [];
  const request = async ({ path = "" }: { readonly path?: string | null }) => {
    requested.push(path ?? "");
    if (path === `${REPO}/releases.atom`) {
      return atomFeed([
        "update-feed",
        `v${nightlyB}`,
        `v${stable2}`,
        `v${nightlyA}`,
        `v${stable1}`,
      ]);
    }
    if (path === `${REPO}/releases/latest`) return JSON.stringify({ tag_name: `v${stable2}` });
    if (path === `${REPO}/releases/download/update-feed/nightly.json`) {
      return JSON.stringify({ tag_name: `v${nightlyB}`, name: nightlyB, body: "pointer notes" });
    }
    const manifest = /\/releases\/download\/v([^/]+)\/(latest|nightly)-linux\.yml$/.exec(
      path ?? "",
    );
    if (manifest) {
      return `version: ${manifest[1]}\nfiles:\n  - url: N4-Code-${manifest[1]}-x86_64.AppImage\n    sha512: abc\n    size: 1\npath: N4-Code-${manifest[1]}-x86_64.AppImage\nsha512: abc\n`;
    }
    throw new Error(`unexpected request ${path}`);
  };
  const provider = new GitHubProvider(
    { provider: "github", owner: "neko782", repo: "n4-code" },
    {
      allowPrerelease: channel === "nightly",
      channel,
      currentVersion: semver.parse(currentVersion),
      fullChangelog: channel === "nightly",
    } as ProviderArgs[1],
    {
      isUseMultipleRangeRequest: false,
      platform: "linux",
      executor: { request },
    } as ProviderArgs[2],
  );
  const info = await provider.getLatestVersion();
  return {
    tag: info.tag,
    version: info.version,
    newer: semver.gt(info.version, currentVersion),
    manifest: requested.find((path) => path.endsWith(".yml")),
  };
};

describe("N4 releases through upstream's GitHub updater", () => {
  it("offers a stable build the newest stable release, a second N4 release on the same upstream", async () => {
    expect(await offered("latest", stable1)).toEqual({
      tag: `v${stable2}`,
      version: stable2,
      newer: true,
      manifest: `${REPO}/releases/download/v${stable2}/latest-linux.yml`,
    });
    expect((await offered("latest", stable2)).newer).toBe(false);
  });

  it("offers a nightly build the newest nightly prerelease", async () => {
    expect(await offered("nightly", nightlyA)).toEqual({
      tag: `v${nightlyB}`,
      version: nightlyB,
      newer: true,
      manifest: `${REPO}/releases/download/v${nightlyB}/nightly-linux.yml`,
    });
  });
});

describe("macOS manual update notice", () => {
  const assets = [{ name: "N4-Code-arm64.dmg", browser_download_url: "https://example.invalid/d" }];
  const releases = [
    { tag_name: `v${nightlyB}`, prerelease: true, html_url: "https://example.invalid/nb", assets },
    { tag_name: `v${stable2}`, prerelease: false, html_url: "https://example.invalid/s2", assets },
  ];

  it("finds the newer release on the running build's channel", async () => {
    const fetchJson = async (url: string) => {
      expect(url).toBe("https://api.github.com/repos/neko782/n4-code/releases?per_page=30");
      return releases;
    };
    expect((await findManualUpdate(stable1, fetchJson))?.html_url).toBe(
      "https://example.invalid/s2",
    );
    expect((await findManualUpdate(nightlyA, fetchJson))?.html_url).toBe(
      "https://example.invalid/nb",
    );
    expect(await findManualUpdate(stable2, fetchJson)).toBeUndefined();
    expect(
      await findManualUpdate(stable1, async () => ({ message: "rate limited" })),
    ).toBeUndefined();
  });
});
