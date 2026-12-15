// N4's own app updates, read from GitHub Releases (see n4-code's docs/RELEASING.md). Android
// downloads the APK, checks its sha256 against the release's SHA256SUMS and hands it to the system
// installer, which refuses it unless it is signed with the installed app's key. iOS builds are
// sideloaded, so they only say an update exists; SideStore installs it from N4's source.
import { isN4Build } from "@t3tools/n4-build";
import {
  apkAssetName,
  CHECKSUMS_ASSET,
  n4ChannelOf,
  n4ReleaseUrls,
  offeredUpdate,
  parseChecksums,
  type GitHubRelease,
} from "@t3tools/n4-build/release";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import { getMessages, msg } from "gt-react-native";
import { AppState, Linking, Platform } from "react-native";

import * as Dialog from "../components/ui/Dialog";

const AUTO_CHECK_KEY = "n4.updates.autoCheck";
const NOTIFIED_KEY = "n4.updates.notified";
const HASH_CHUNK = 4 * 1024 * 1024;

/** This build's N4 version, stamped by CI; null in dev builds, which never check. */
export function currentN4Version(): string | null {
  const version = (Constants.expoConfig?.extra as { n4Version?: unknown } | undefined)?.n4Version;
  return typeof version === "string" && n4ChannelOf(version) !== null ? version : null;
}

export interface N4Update {
  readonly version: string;
  readonly pageUrl: string;
  /** Android only: the APK and the checksum file that vouches for it. */
  readonly apk?: { readonly name: string; readonly url: string; readonly checksumsUrl: string };
}

type FetchJson = (url: string) => Promise<unknown>;

const fetchJson: FetchJson = async (url) => {
  const response = await fetch(url, { headers: { accept: "application/vnd.github+json" } });
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}.`);
  return response.json();
};

/** The newer release on this build's channel, or null when this build is current. */
export async function checkForN4Update(
  current: string,
  platform: string = Platform.OS,
  fetchReleases: FetchJson = fetchJson,
): Promise<N4Update | null> {
  const releases = await fetchReleases(n4ReleaseUrls().list);
  if (!Array.isArray(releases)) throw new Error("GitHub returned an unexpected release list.");
  const release = offeredUpdate(
    current,
    releases as GitHubRelease[],
    platform === "ios" ? ".ipa" : ".apk",
  );
  if (release === undefined) return null;
  const version = release.tag_name.replace(/^v/, "");
  const pageUrl = release.html_url ?? n4ReleaseUrls().page;
  if (platform !== "android") return { version, pageUrl };
  const asset = (name: string) => release.assets?.find((candidate) => candidate.name === name);
  const apk = asset(apkAssetName(version));
  const checksums = asset(CHECKSUMS_ASSET);
  if (apk === undefined || checksums === undefined) return { version, pageUrl };
  return {
    version,
    pageUrl,
    apk: {
      name: apk.name,
      url: apk.browser_download_url,
      checksumsUrl: checksums.browser_download_url,
    },
  };
}

/** Lowercase hex sha256 of a file read in chunks, so a large APK never sits in memory whole. */
export function sha256OfChunks(readChunk: (length: number) => Uint8Array): string {
  const hash = sha256.create();
  for (let chunk = readChunk(HASH_CHUNK); chunk.byteLength > 0; chunk = readChunk(HASH_CHUNK)) {
    hash.update(chunk);
  }
  return bytesToHex(hash.digest());
}

/** Downloads, verifies and opens the system installer for an Android update. */
export async function installN4Update(update: N4Update): Promise<void> {
  const apk = update.apk;
  if (apk === undefined) throw new Error("This release has no APK for this device.");
  const checksumsResponse = await fetch(apk.checksumsUrl);
  if (!checksumsResponse.ok) throw new Error(`GitHub answered HTTP ${checksumsResponse.status}.`);
  const expected = parseChecksums(await checksumsResponse.text()).get(apk.name);
  if (expected === undefined) throw new Error(`${CHECKSUMS_ASSET} does not list ${apk.name}.`);

  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.cache, "n4-updates");
  if (directory.exists) directory.delete();
  directory.create({ intermediates: true });
  const file = await File.downloadFileAsync(apk.url, new File(directory, apk.name));
  const handle = file.open();
  let actual: string;
  try {
    actual = sha256OfChunks((length) => handle.readBytesSync(length));
  } finally {
    handle.close();
  }
  if (actual !== expected) {
    file.delete();
    throw new Error("The download does not match its published checksum. Nothing was installed.");
  }
  const IntentLauncher = await import("expo-intent-launcher");
  await IntentLauncher.startActivityAsync("android.intent.action.VIEW", {
    data: file.contentUri,
    type: "application/vnd.android.package-archive",
    // FLAG_GRANT_READ_URI_PERMISSION, so the installer can read the cached APK.
    flags: 1,
  });
}

export async function readAutoCheck(): Promise<boolean> {
  return (await SecureStore.getItemAsync(AUTO_CHECK_KEY).catch(() => null)) !== "0";
}

export async function writeAutoCheck(enabled: boolean): Promise<void> {
  await SecureStore.setItemAsync(AUTO_CHECK_KEY, enabled ? "1" : "0");
}

/** Offers to update (Android) or says an update exists (iOS); shared by the launch check and Settings. */
export async function presentN4Update(
  update: N4Update,
  openUrl: (url: string) => void,
): Promise<void> {
  const m = await getMessages();
  const title = m(msg("N4 Code {version} is available"), { version: update.version });
  if (update.apk !== undefined) {
    Dialog.confirm({
      title,
      message: m(msg("Download it, check its checksum and open the installer?")),
      confirmText: m(msg("Update")),
      onConfirm: () => {
        installN4Update(update).catch((error: unknown) =>
          Dialog.alert(
            m(msg("Could not update")),
            error instanceof Error ? error.message : String(error),
          ),
        );
      },
    });
    return;
  }
  Dialog.confirm({
    title,
    message:
      Platform.OS === "ios"
        ? m(msg("Update it from SideStore or AltStore, or download it from the release page."))
        : m(msg("Download it from the release page.")),
    confirmText: m(msg("Open release page")),
    onConfirm: () => openUrl(update.pageUrl),
  });
}

/** Checks once at launch when the user allows it, and tells them about each new version once. */
export function installN4UpdateCheck(): () => void {
  const current = currentN4Version();
  if (!isN4Build() || current === null) return () => undefined;
  const openUrl = (url: string) => void Linking.openURL(url);
  let cancelled = false;
  const run = async () => {
    if (!(await readAutoCheck())) return;
    const update = await checkForN4Update(current);
    if (cancelled || update === null) return;
    if ((await SecureStore.getItemAsync(NOTIFIED_KEY).catch(() => null)) === update.version) return;
    await SecureStore.setItemAsync(NOTIFIED_KEY, update.version);
    // An alert raised while backgrounded is lost; wait for the app to be on screen.
    if (AppState.currentState !== "active") {
      const subscription = AppState.addEventListener("change", (state) => {
        if (state !== "active") return;
        subscription.remove();
        if (!cancelled) presentN4Update(update, openUrl).catch(() => undefined);
      });
      return;
    }
    await presentN4Update(update, openUrl);
  };
  run().catch(() => undefined);
  return () => {
    cancelled = true;
  };
}
