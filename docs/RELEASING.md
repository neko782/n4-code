# Releasing N4 Code

N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.

CI publishes GitHub Releases on `neko782/n4-code` for two channels, and the web app on the
repository's GitHub Pages. Nothing goes to app stores,
EAS, npm or AUR, and nothing touches T3's release feeds. The versioning and URLs below live in one
module, `overlay/packages/n4-build/src/release.ts`, which the workflows (through
`tools/release.ts`), the desktop updater and the mobile update check all use.

## Channels and versions

| Channel | Follows                          | Version                          | Release                     |
| ------- | -------------------------------- | -------------------------------- | --------------------------- |
| stable  | upstream's latest stable release | `X.Y.Z-n4.K`, e.g. `0.1.15-n4.2` | marked **Latest**           |
| nightly | upstream's latest nightly, daily | `X.Y.Z-nightly.YYYYMMDD.N`       | **Pre-release**, not latest |

- **Stable.** `X.Y.Z` is upstream's tag; `K` counts N4 releases on that tag, so a fix shipped on
  the same upstream release sorts after the first (`-n4.1` < `-n4.2`) and before the next upstream
  release. Upstream's `desktopUpdateChannelOf` reads it as stable.
- **Nightly.** `X.Y.Z` is the desktop package's patch + 1 (upstream's own nightly rule) and `N` is
  `4000000 + run number` of the nightly workflow. Upstream's channel logic reads it as nightly; T3's
  run numbers are four digits, so an N4 nightly never shares a version with a T3 one.
- **Mobile build number** (Android `versionCode`, iOS `CFBundleVersion`): minutes since 2025-01-01
  UTC, so every build of either channel installs over the previous one.
- Tags are `v<version>`. Never reuse or retag a published version.

## Workflows

All of them run only on `schedule` and `workflow_dispatch`, and every job has
`if: ${{ !github.event.repository.private }}`, so a private repo spends no runner minutes. Keep it
that way. They use the workflow's own `GITHUB_TOKEN`.

- **N4 nightly** (`nightly.yml`, daily): `check` bumps `upstream.lock` with `tools/bump.ts`
  (install, tests) to the commit of upstream's newest `vX.Y.Z-nightly.YYYYMMDD.N` tag, the commit
  T3's own nightly built, never backwards (a pin moved by hand past it stays put). It hands the
  result to `bump`, which pushes it, or files "N4 nightly: upstream bump fails" and keeps the last
  good pin; the `pin` job then fails the run, so a failed bump is never green. The run builds only
  when it has something new: a commit the latest nightly already built is skipped when the run is
  scheduled or its bump failed. `bump` also keeps one issue open while the patches
  don't apply at the stable pin. Then it builds desktop (Linux AppImage, Windows NSIS, macOS dmg),
  the CLI archives (Linux x64 and arm64, macOS arm64), Android (`android`, then `android-sign`) and
  iOS, and publishes a prerelease in parts (below).
- **N4 stable** (`stable.yml`, daily): when upstream's latest release is newer than
  `upstream-stable.lock`, `check` runs `tools/bump.ts --channel stable`. On success `bump` commits
  the lock and starts **N4 stable release**; on failure it keeps one issue open and the previous
  stable stays the latest release.
- **N4 stable release** (`stable-release.yml`, dispatch only): builds the stable pin with
  `patches-stable/` overrides and publishes `X.Y.Z-n4.K` as the latest release. Run it by hand to
  ship an N4 fix on the same upstream release (it picks the next `K`).

- **N4 web** (`web.yml`, dispatch only): builds the web app from the newest stable and nightly
  releases' commits and publishes both to GitHub Pages (see [Web app](#web-app)). The nightly and the
  stable release start it as soon as their release is up; run it by hand to redeploy.

- **N4 Mac retry** (`mac-retry.yml`, every half hour): GitHub cancels a job when no hosted Mac is
  free for too long. This reruns such jobs in the newest nightly and stable release runs.

### What runs upstream code, and what holds a secret

Every job that materializes, installs, tests or builds upstream code is treated as untrusted:
the nightly builds upstream's latest nightly commit, and anything in its dependency tree can read
the job's files, environment and memory. So:

- **Those jobs get `contents: read` and no secrets.** That is `check` in both bump workflows and
  every build job (`desktop`, `cli`, `mac`, `android`, `ios`, and `build` in N4 web). Their checkouts don't keep the token
  (`persist-credentials: false`), and none of them can write issues: one `report` job per workflow
  files "build or release fails" when any job failed.
- **Pushing is split from bumping.** `check` uploads its result (`n4-bump`: the patch of
  `upstream.lock`, `overlay/` and `patches/`, the reports, the desktop `package.json` for the
  version; for stable, `n4-stable-bump`: the new `upstream-stable.lock`). `bump` holds
  `contents: write`, runs no upstream code and installs nothing. It treats the result as untrusted:
  the nightly patch may touch only `upstream.lock`, `overlay/` and `patches/*.patch`, as regular
  files (no symlinks or submodules), the stable lock must be `<commit> <tag>` for the tag it
  checked, and `main` must not have moved since `check` started. `tools/bump.ts` itself never
  pushes, so it works the same locally.
- **The Android keystore only reaches `android-sign`.** `android` builds the release APK with
  Expo's template signing (its debug key) and uploads it as `n4-unsigned-android-apk`.
  `android-sign` checks out only `.github/actions/sign-android`, restores no cache, zipaligns and
  signs it with the SDK's `apksigner` (v2 and v3 schemes, build-tools pinned in the action), and
  uploads `n4-android-apk` with `N4-Code-<version>.apk`, which the release picks up.
- **Only `deploy` can publish the site.** It holds `pages: write`, checks out nothing and moves the
  two builds' files into place.
- **Stable builds restore no cache.** Nightly keeps its pnpm store and Gradle/ccache caches under
  `n4-pnpm-nightly-*` and `n4-android-nightly-*`; stable builds and the stable bump use none. (Any
  job on `main` could write any cache key, so keying alone would not keep a bad nightly out.)
- **Published releases only gain files.** `publish-release` overwrites a draft freely. Once a
  release is published, it refuses to replace a file with different contents (an identical file,
  from a rerun, is skipped); only `SHA256SUMS` and `sidestore-*.json` are rewritten as parts
  arrive. The `update-feed` release is rewritten on purpose by every nightly.

### Releases come in parts

Windows, Linux and Android publish as soon as they are built. macOS (app and CLI) and iOS each join
the same release when their own builds finish, so a shortage of Macs never holds the others back.
`release`, `release-mac` and `release-ios` all run the `publish-release` action and take turns,
because each rewrites `SHA256SUMS`. Until a release has its macOS or iOS files:

- the macOS and iOS apps don't offer it (`offeredUpdate` looks for a `.dmg` or `.ipa`),
- the SideStore sources keep offering the previous IPA,
- SSH to a Mac fails from a desktop app of that version, because the Mac CLI archive isn't there.

The first part is created as a draft and published once its files are up, so updaters never see half
of it. A failure files "N4 nightly/stable: build or release fails", and the issue closes once all
parts are up. Rerunning a failed run reuses the same version: files of a draft are replaced, files
already on a published release are kept, and a rebuilt file that differs from the published one
fails the job (ship a new version instead).

**Don't push changes under `.github/workflows/` while a release is building.** The workflow token
can't create a release on a commit whose workflow files differ from `main`'s, so publishing fails
with HTTP 403. To recover, create the release as yourself on the built commit, then rerun the failed
job, which uploads the files and publishes the draft:

```sh
git push origin <built commit>:refs/tags/v<version>
gh release create v<version> --verify-tag --draft --title "N4 Code <version>" --notes "..."
gh run rerun <run> --failed
```

## Release assets and URLs

Each release carries the desktop installers with electron-updater metadata (`latest*.yml` or
`nightly*.yml` plus blockmaps), `n4-<version>-<platform>-<arch>.tar.gz`, `N4-Code-<version>.apk`, `N4-Code-<version>.ipa`, `n4-icon.png`,
`sidestore-<channel>.json` and `SHA256SUMS` over all of them.

| What                     | URL                                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| Stable SideStore source  | `https://github.com/neko782/n4-code/releases/latest/download/sidestore-stable.json`       |
| Nightly SideStore source | `https://github.com/neko782/n4-code/releases/download/update-feed/sidestore-nightly.json` |
| Releases API (mobile)    | `https://api.github.com/repos/neko782/n4-code/releases?per_page=30`                       |

`releases/latest` never points at a prerelease, so the nightly source and the desktop nightly
pointer live on a fixed prerelease tagged `update-feed`, refreshed by every nightly. Don't delete
it. Nightlies are pruned to the newest 10; stable releases are kept.

## What updates how

- **Windows (NSIS) and Linux (AppImage):** electron-updater installs updates from this repo's
  releases, staying in the channel the build came from (`app-update.yml` is baked with
  `neko782/n4-code`). Stable reads `releases/latest`; nightly reads the `update-feed` pointer.
- **macOS:** Squirrel.Mac only installs an update whose code signature satisfies the running app's
  designated requirement, and an ad hoc signature's requirement is its own hash, so unsigned
  builds can't update themselves. N4 turns the updater off on macOS and shows a notification that
  opens the release page. Signing with a Developer ID would make the normal updater work.
- **Android:** the app checks the releases API at launch (Settings → Updates can turn it off, or
  check by hand), downloads the APK, checks it against `SHA256SUMS`, and opens the system
  installer. It installs over the old app only because every build is signed with the same key.
- **iOS:** SideStore/AltStore update from the source. The app also shows a one-time notice per
  version with the release link.
- **Server CLI:** the desktop app installs the archive of its own version on machines it reaches over
  SSH, so a release without the CLI archives breaks SSH there. `n4 update` follows the same
  releases. npm self-update stays off.

## n4-meet directory

Builds look servers up in `https://n4-meet.uwunya.org` (`meetUrl` in
`overlay/packages/n4-build/src/brand.ts`). It is a Cloudflare Worker deployed by hand, not by CI:

```sh
cd infra/n4-meet            # in a materialized tree
bunx wrangler@4 login
bunx wrangler@4 deploy --domain n4-meet.uwunya.org
```

The domain is passed on the command line and kept out of `wrangler.jsonc`, so forks deploy their
own. Redeploy only when `infra/n4-meet` or the record format in `packages/n4-gateway/src/meet.ts`
changes, and before releasing builds that need the change. Check it with
`node packages/n4-gateway/scripts/live-meet.ts`, which pairs and connects a throwaway server and
device through it.

## Web app

<https://n4.uwunya.org> (`webAppUrl` in `brand.ts`) is two parts:

- **GitHub Pages** (`https://neko782.github.io/n4-code/`) holds the builds as `latest/` (stable) and
  `nightly/`. CI writes it with the workflow's own token. The app doesn't run from that address.
- **The `infra/n4-web` Worker** serves them from Pages: `latest/`, or `nightly/` for a browser that
  chose it in Settings. It gives the app an origin of its own, since the browser keeps servers' keys
  per origin and every `github.io` project of an account shares one, and adds headers Pages can't
  send. It is deployed by hand, only when `infra/n4-web` changes:

```sh
cd infra/n4-web             # in a materialized tree
bunx wrangler@4 deploy --domain n4.uwunya.org
```

A fork sets `PAGES_URL` in its `wrangler.jsonc` and `webAppUrl`, and turns Pages on once with
**Settings → Pages → Source: GitHub Actions**. A release from before the web app existed has no build
script, so its channel is built from `main`.

## One-time setup when the repo goes public

1. Make the repository public. Every job then runs; there is no other switch in the workflows.
2. Open **Actions**, enable workflows if GitHub asks.
3. Add the Android keystore secrets (below). Without them `android-sign` fails, and so does the
   release.
4. Run **N4 nightly**, then **N4 stable**, with **Run workflow**. N4 stable publishes the first
   stable release only when upstream has a release newer than the lock; to publish the current
   pin, run **N4 stable release** directly.
5. Check the first releases: the SideStore source URLs load, `SHA256SUMS` matches, and a desktop
   build from the previous release offers the update.
6. Protect the tags and releases (below).

### Protecting tags and releases

The workflows never retag or replace a published file, but the repository should enforce it too.

- **Tag ruleset** (**Settings → Rules → Rulesets → New tag ruleset**, active, no bypass):
  - Target `v*` and `update-feed`: **Restrict updates** (no moving a tag) and **Block force
    pushes**.
  - Target `v*-n4.*` (stable tags) and `update-feed`: also **Restrict deletions**.
  - Don't restrict deletion of all of `v*`, and don't restrict creation: the nightly prunes old
    nightlies with `gh release delete --cleanup-tag`, and the release jobs create tags with the
    workflow token.
- **Immutable releases** (**Settings → General → Releases → Enable release immutability**) are
  the stronger guard: GitHub then locks a published release's assets and tag. It conflicts with
  this design, so it is off for now:
  - macOS and iOS add their files to a release that `main` already published, and every part
    rewrites `SHA256SUMS` (and `ios` the SideStore source) on it. With immutability on, those
    uploads fail.
  - The `update-feed` prerelease is rewritten by every nightly on purpose. Only releases published
    after immutability is turned on are locked, so an existing `update-feed` keeps working, but
    if it is ever deleted and recreated it would be locked after its first nightly.
  - To turn it on, first keep each release a draft until every part is in (`release-mac` and
    `release-ios` would publish it, so a Mac shortage would hold the whole release back), and move
    the nightly pointer and SideStore source off a release (for example to GitHub Pages).

### Android signing keystore

Android only installs an update over an existing app when both are signed with the same key, so
every build is signed with one long-lived keystore kept in repository secrets. Generate it once,
offline, and back it up; losing it means every user has to uninstall before updating.
Only the `android-sign` job references these secrets, and it runs no upstream code.

The maintainer's keystore lives outside every repository, at `~/.config/n4code/android-release.jks`
(alias `n4code`), with its passwords in `~/.config/n4code/android-release.env`. Both files are
mode 600 and the directory 700. To make a new one:

```sh
keytool -genkeypair -v -storetype PKCS12 \
  -keystore ~/.config/n4code/android-release.jks -alias n4code \
  -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=N4 Code"
```

Add these repository secrets (**Settings → Secrets and variables → Actions**):

| Secret                         | Value                                                               |
| ------------------------------ | ------------------------------------------------------------------- |
| `N4_ANDROID_KEYSTORE_BASE64`   | `base64 -w0 ~/.config/n4code/android-release.jks` (macOS: `-i`)     |
| `N4_ANDROID_KEYSTORE_PASSWORD` | `N4_ANDROID_KEYSTORE_PASSWORD` from `android-release.env`           |
| `N4_ANDROID_KEY_ALIAS`         | `n4code`                                                            |
| `N4_ANDROID_KEY_PASSWORD`      | `N4_ANDROID_KEY_PASSWORD` from `android-release.env` (PKCS12: same) |

Pipe the base64 straight into the secret (for example
`base64 -w0 ~/.config/n4code/android-release.jks | gh secret set N4_ANDROID_KEYSTORE_BASE64`)
instead of leaving a `.b64` copy on disk.

## When a stable bump fails

The issue names the failing patch or check. Usually upstream changed a file between its last
stable release and `main`, and the shared patch was refreshed for `main`. Either make the patch
apply at both pins, or add a stable-only override as described in
[DEVELOPING.md](DEVELOPING.md#a-patch-that-differs-between-channels), commit, and rerun N4 stable.
