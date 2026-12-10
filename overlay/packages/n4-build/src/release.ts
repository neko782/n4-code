// N4's release versions, channels and download URLs: the one place CI, the desktop updater hook
// and the mobile update check agree on them. See n4-code's docs/RELEASING.md for the scheme.
import { N4_BRAND } from "./brand.ts";

export type N4Channel = "stable" | "nightly";

/**
 * N4 nightly build numbers start here. T3 nightlies end in their release workflow's run number
 * (about 5,800 in December 2026), so an N4 nightly never shares a version with a T3 one.
 */
export const N4_NIGHTLY_BUILD_BASE = 4_000_000;

const CORE = /^(\d+)\.(\d+)\.(\d+)$/;
const STABLE = /^(\d+\.\d+\.\d+)-n4\.([1-9]\d*)$/;
const NIGHTLY = /^(\d+\.\d+\.\d+)-nightly\.(\d{8})\.(\d+)$/;

const stripV = (version: string) => version.replace(/^v/, "");

/**
 * The stable N4 version for upstream stable tag `upstreamTag` (`v0.1.15` → `0.1.15-n4.1`). Each
 * further N4 release on the same upstream tag counts up (`0.1.15-n4.2`), given the existing tags.
 */
export function n4StableVersion(upstreamTag: string, existingTags: Iterable<string>): string {
  const core = stripV(upstreamTag);
  if (!CORE.test(core)) throw new Error(`not an upstream stable tag: ${upstreamTag}`);
  let last = 0;
  for (const tag of existingTags) {
    const match = STABLE.exec(stripV(tag));
    if (match?.[1] === core) last = Math.max(last, Number(match[2]));
  }
  return `${core}-n4.${last + 1}`;
}

/**
 * The nightly N4 version, shaped like upstream's (`<next patch>-nightly.<date>.<build>`) so its
 * channel logic reads it as nightly, with the build number offset by N4_NIGHTLY_BUILD_BASE.
 */
export function n4NightlyVersion(desktopVersion: string, date: string, runNumber: number): string {
  const match = CORE.exec(desktopVersion.replace(/[-+].*$/, ""));
  if (!match) throw new Error(`not a version: ${desktopVersion}`);
  if (!/^\d{8}$/.test(date)) throw new Error(`not a YYYYMMDD date: ${date}`);
  if (!Number.isInteger(runNumber) || runNumber < 1)
    throw new Error(`bad run number: ${runNumber}`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}-nightly.${date}.${N4_NIGHTLY_BUILD_BASE + runNumber}`;
}

/** The channel of an N4 version (a leading `v` is fine), or null for anything N4 never ships. */
export function n4ChannelOf(version: string): N4Channel | null {
  const bare = stripV(version);
  if (STABLE.test(bare)) return "stable";
  const nightly = NIGHTLY.exec(bare);
  return nightly && Number(nightly[3]) > N4_NIGHTLY_BUILD_BASE ? "nightly" : null;
}

/** Semver precedence of two versions (leading `v` allowed): negative, zero or positive. */
export function compareVersions(a: string, b: string): number {
  const split = (version: string) => {
    const [core = "", pre] = stripV(version).replace(/\+.*$/, "").split(/-(.*)/s);
    return { core: core.split(".").map(Number), pre: pre === undefined ? [] : pre.split(".") };
  };
  const left = split(a);
  const right = split(b);
  for (let i = 0; i < 3; i++) {
    const diff = (left.core[i] ?? 0) - (right.core[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  if (left.pre.length === 0 || right.pre.length === 0) {
    return right.pre.length === 0 ? (left.pre.length === 0 ? 0 : -1) : 1;
  }
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return Math.sign(diff);
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

const MOBILE_BUILD_EPOCH = Date.UTC(2025, 0, 1);

/**
 * Android versionCode and iOS CFBundleVersion: minutes since 2025-01-01 UTC at build time, so a
 * later build of either channel always installs over an earlier one.
 */
export function n4MobileBuildNumber(atMs: number): number {
  return Math.floor((atMs - MOBILE_BUILD_EPOCH) / 60_000);
}

export interface GitHubReleaseAsset {
  readonly name: string;
  readonly browser_download_url: string;
  readonly size?: number;
}

export interface GitHubRelease {
  readonly tag_name: string;
  readonly html_url?: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly published_at?: string | null;
  readonly assets?: ReadonlyArray<GitHubReleaseAsset>;
}

/** The newest published release on `channel` (stable releases must not be marked prerelease). */
export function newestRelease<R extends GitHubRelease>(
  releases: ReadonlyArray<R>,
  channel: N4Channel,
): R | undefined {
  let newest: R | undefined;
  for (const release of releases) {
    if (release.draft === true || n4ChannelOf(release.tag_name) !== channel) continue;
    if (channel === "stable" && release.prerelease === true) continue;
    if (newest === undefined || compareVersions(release.tag_name, newest.tag_name) > 0) {
      newest = release;
    }
  }
  return newest;
}

/**
 * The newest release on `current`'s channel when it is newer than `current`. Only releases that
 * carry a file ending in `extension` count: macOS and iOS files join a release after the others.
 */
export function offeredUpdate<R extends GitHubRelease>(
  current: string,
  releases: ReadonlyArray<R>,
  extension: ".apk" | ".dmg" | ".ipa",
): R | undefined {
  const channel = n4ChannelOf(current);
  if (channel === null) return undefined;
  const newest = newestRelease(
    releases.filter((release) => release.assets?.some((asset) => asset.name.endsWith(extension))),
    channel,
  );
  return newest !== undefined && compareVersions(newest.tag_name, current) > 0 ? newest : undefined;
}

export const N4_FEED_TAG = "update-feed";
export const apkAssetName = (version: string) => `N4-Code-${version}.apk`;
export const ipaAssetName = (version: string) => `N4-Code-${version}.ipa`;
export const sideStoreSourceName = (channel: N4Channel) => `sidestore-${channel}.json`;
export const CHECKSUMS_ASSET = "SHA256SUMS";

/** Public URLs of N4's releases in `repository` (`owner/repo`). */
export function n4ReleaseUrls(repository: string = N4_BRAND.releaseRepository) {
  const site = `https://github.com/${repository}/releases`;
  const api = `https://api.github.com/repos/${repository}/releases`;
  return {
    page: site,
    api,
    /** Newest releases first, prereleases included. */
    list: `${api}?per_page=30`,
    /** GitHub's latest release: the newest stable one. */
    latest: `${api}/latest`,
    sideStoreSource: (channel: N4Channel) =>
      channel === "stable"
        ? `${site}/latest/download/${sideStoreSourceName("stable")}`
        : `${site}/download/${N4_FEED_TAG}/${sideStoreSourceName("nightly")}`,
  };
}

/** `sha256sum` output as file name → lowercase hex digest. */
export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      checksums.set(match[2], match[1].toLowerCase());
    }
  }
  return checksums;
}

export interface SideStoreSourceInput {
  readonly channel: N4Channel;
  readonly version: string;
  /** CFBundleVersion of the IPA (n4MobileBuildNumber). */
  readonly buildVersion: string;
  readonly date: string;
  readonly downloadURL: string;
  readonly size: number;
  readonly sha256: string;
  readonly notes: string;
  readonly iconURL: string;
  readonly repository?: string;
}

/**
 * An AltStore/SideStore source (v2 format) offering one IPA. `version` must equal the IPA's
 * CFBundleShortVersionString, so it is the version core; the N4 version goes in the notes.
 */
export function sideStoreSource(input: SideStoreSourceInput) {
  const urls = n4ReleaseUrls(input.repository);
  const nightly = input.channel === "nightly";
  const name = nightly ? `${N4_BRAND.displayName} Nightly` : N4_BRAND.displayName;
  return {
    name,
    identifier: `${N4_BRAND.iosBundleId}.source.${input.channel}`,
    sourceURL: urls.sideStoreSource(input.channel),
    subtitle: "End-to-end encrypted remote access to your coding agents.",
    website: `https://github.com/${input.repository ?? N4_BRAND.releaseRepository}`,
    iconURL: input.iconURL,
    tintColor: "#1f1f1f",
    apps: [
      {
        name: N4_BRAND.displayName,
        bundleIdentifier: N4_BRAND.iosBundleId,
        developerName: "N4 Code contributors",
        subtitle: "Unofficial fork of T3 Code with end-to-end encrypted remote access.",
        localizedDescription:
          "N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc. Pair with your N4 Code server by QR code and drive your coding agents from anywhere over an end-to-end encrypted, post-quantum channel.",
        iconURL: input.iconURL,
        tintColor: "#1f1f1f",
        category: "developer",
        versions: [
          {
            version: input.version.replace(/[-+].*$/, ""),
            buildVersion: input.buildVersion,
            date: input.date,
            localizedDescription: `${name} ${input.version}\n\n${input.notes}`.trim(),
            downloadURL: input.downloadURL,
            size: input.size,
            sha256: input.sha256,
            minOSVersion: "18.0",
          },
        ],
        appPermissions: { entitlements: [], privacy: {} },
      },
    ],
    news: [],
  };
}
