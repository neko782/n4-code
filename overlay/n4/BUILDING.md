# Building N4 Code

N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.

N4's source lives in the `n4-code` repo as `upstream.lock` (a pinned pingdotgg/t3code commit),
`overlay/` (files N4 adds) and `patches/` (one patch per upstream file N4 changes). A buildable
tree like this one is made from it with `node tools/materialize.ts <dir>`.

Builds come from `n4-code`'s `.github/workflows/nightly.yml`. Nothing is published: every build is
a workflow artifact kept for 14 days. The workflow:

1. Runs `node tools/bump.ts upstream/main`: materializes at upstream's head (`git apply --3way`; a
   conflict where N4 only added first-line imports merges by itself), typechecks the packages N4
   touches, runs the N4 tests, `vp run i18n:check` and a rebrand dry run. On success it commits the
   new `upstream.lock` and refreshed patches to `n4-code` `main` with a plain push. On failure it
   opens or updates one issue naming each failing patch or check, and the build continues from
   the last good pin.
2. Materializes the pin, rebrands it with `scripts/n4/rebrand.ts`, and builds the desktop app
   unsigned (Linux AppImage and .deb, Windows NSIS, macOS dmg), an Android release APK, and an
   unsigned iOS `.ipa` for SideStore or AltStore.

## Working on N4

```sh
node ../n4-code/tools/materialize.ts ../n4-work --reference ../t3code   # or reuse a tree
# edit in ../n4-work, run it, test it
node ../n4-code/tools/export.ts ../n4-work                              # back into overlay/ and patches/
git -C ../n4-code add -A && git -C ../n4-code commit                    # commit in n4-code
```

Materialize refuses to overwrite uncommitted edits or commits it did not make; export first.
Export takes the tree's whole diff against the pin, so commits made in the tree are fine but are
not kept as separate commits: `n4-code`'s history is the record.

When a bump fails, materialize at the new upstream commit (it leaves conflict markers in the failing
files), resolve them, and run `node tools/export.ts <tree> --pin <that commit>`, which also moves
`upstream.lock`.

## One-time setup

### Enable the schedule

CI stays off while `n4-code` is private: every job in `nightly.yml` is guarded with
`if: ${{ !github.event.repository.private }}`, and the workflow only runs on `schedule` and
`workflow_dispatch`, never on push, so a private repo spends no runner minutes. Once the repo is
public:

Open **Actions** in `n4-code`, enable workflows if GitHub asks, then run **N4 nightly** once with
**Run workflow**. The workflow pushes bumps and files issues with its own `GITHUB_TOKEN` (it asks
for `contents: write` and `issues: write` itself), so no extra token is needed.

### Android signing keystore

Android only installs an update over an existing app when both are signed with the same key, so
nightlies are signed with one long-lived keystore kept in repository secrets. Generate it once,
offline, and back it up; losing it means uninstalling before the next nightly installs.

```sh
keytool -genkeypair -v -storetype PKCS12 \
  -keystore n4-release.jks -alias n4 \
  -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=N4 Code nightly"
base64 -w0 n4-release.jks > n4-release.jks.b64   # macOS: base64 -i n4-release.jks
```

Add these repository secrets (**Settings → Secrets and variables → Actions**):

| Secret                         | Value                                    |
| ------------------------------ | ---------------------------------------- |
| `N4_ANDROID_KEYSTORE_BASE64`   | contents of `n4-release.jks.b64`         |
| `N4_ANDROID_KEYSTORE_PASSWORD` | the keystore password you chose          |
| `N4_ANDROID_KEY_ALIAS`         | `n4`                                     |
| `N4_ANDROID_KEY_PASSWORD`      | the key password (PKCS12: same as above) |

Delete `n4-release.jks.b64` afterwards and keep `n4-release.jks` somewhere safe.

### n4-meet directory (optional)

Servers reach devices off the LAN through a Cloudflare quick tunnel whose hostname changes on every
restart. Deploy `infra/n4-meet` to your own free Cloudflare account and put its URL in `meetUrl` in
`packages/n4-build/src/brand.ts` so paired devices can find the new hostname. Without it, devices
find the server on the LAN or at an address you type. See [infra/n4-meet](../infra/n4-meet/README.md).

## Installing

- **Desktop:** download `n4-desktop-*` from the run. The builds are unsigned: on macOS, right-click
  the app and choose **Open** the first time (or `xattr -dr com.apple.quarantine "N4 Code.app"`);
  on Windows, choose **More info → Run anyway**.
- **Android:** download `n4-android-apk` and install the APK. Later nightlies install over it.
- **iOS:** download `n4-ios-ipa-unsigned` and install it with SideStore or AltStore, which sign it
  with your Apple ID. The widget, Live Activities, push notifications, and Sign in with Apple are
  removed from this build because a free signing identity cannot carry them.

## Changing names and IDs

Names, bundle IDs, the Android package, and the URL scheme live in
`packages/n4-build/src/brand.ts`. The placeholder IDs use `io.github.neko782.n4code`. Icons and the
wordmark come from `n4/assets/`.

## Translations

Upstream rewrites the catalogs in `apps/{web,mobile}/src/i18n/translations` almost daily, so
`n4-code` never stores them (nor `pnpm-lock.yaml`). N4's translations live in
`n4/i18n/<app>/<locale>.json` under the same keys, with the English in `en.json`. Materialize runs
`scripts/n4/i18n.ts`, which runs `gt generate` and merges `n4/i18n` in, and commits the result as
`n4: generated`. A string whose key changed is matched by its English.

To add N4 strings: run `vp run i18n:generate` in the app, translate the new keys in the catalogs,
run `node scripts/n4/i18n.ts collect` to copy them into `n4/i18n`, then export. Export skips the
catalogs, so only `n4/i18n` reaches `n4-code`.

## Building locally

```sh
N4_BUILD=1 node scripts/n4/rebrand.ts     # rewrites this checkout; run it in a throwaway tree
vp run dist:desktop:linux
```

Never export or commit the rebranded tree.
