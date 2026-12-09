// N4's desktop updates. Windows and Linux use upstream's updater unchanged against the GitHub feed
// the build bakes in (neko782/n4-code, see scripts/n4/release.ts and n4-code's workflows). macOS
// builds are unsigned: Squirrel.Mac installs only an update whose code signature satisfies the
// running app's designated requirement, and an ad hoc signature's requirement is its own cdhash,
// so no other build can ever satisfy it. There, N4 turns the updater off and notifies instead.
import { isN4Build } from "@t3tools/n4-build";
import { n4ReleaseUrls, offeredUpdate, type GitHubRelease } from "@t3tools/n4-build/release";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

export const N4_MANUAL_UPDATE_MESSAGE =
  "N4 Code for macOS is unsigned, so it can't install updates itself. You'll get a notification with a download link when a new version is out.";

/** Whether this build updates by hand: an N4 build on macOS. Upstream's updater stays off there. */
export function n4ManualUpdatesOnly(platform: NodeJS.Platform): boolean {
  return isN4Build() && platform === "darwin";
}

/** The release to tell the user about, or undefined. Throws on a failed request. */
export async function findManualUpdate(
  currentVersion: string,
  fetchJson: (url: string) => Promise<unknown> = defaultFetchJson,
): Promise<GitHubRelease | undefined> {
  const releases = await fetchJson(n4ReleaseUrls().list);
  return Array.isArray(releases) ? offeredUpdate(currentVersion, releases as GitHubRelease[]) : undefined;
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const response = await Electron.net.fetch(url, {
    headers: { accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

const CHECK_EVERY = Duration.hours(6);

const notifyLoop = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!n4ManualUpdatesOnly(environment.platform) || !environment.isPackaged) return;
  let notified: string | undefined;
  // A failed check (offline, rate limited) just waits for the next one.
  const check = Effect.promise(() =>
    findManualUpdate(environment.appVersion).catch(() => undefined),
  ).pipe(
    Effect.flatMap((release) =>
      Effect.sync(() => {
        if (release === undefined || release.tag_name === notified) return;
        notified = release.tag_name;
        const page = release.html_url ?? n4ReleaseUrls().page;
        const notification = new Electron.Notification({
          title: `N4 Code ${release.tag_name.replace(/^v/, "")} is available`,
          body: "Click to download it from GitHub Releases.",
        });
        notification.on("click", () => void Electron.shell.openExternal(page));
        notification.show();
      }),
    ),
  );
  yield* Effect.promise(() => Electron.app.whenReady());
  yield* Effect.sleep(Duration.seconds(30));
  yield* check.pipe(Effect.repeat(Schedule.spaced(CHECK_EVERY)));
});

/** Notifies about new releases on macOS N4 builds; does nothing elsewhere. */
export const layerManualUpdateNotice = Layer.effectDiscard(notifyLoop.pipe(Effect.forkScoped));
