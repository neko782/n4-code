# Building N4 Code

N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.

N4 builds come from `.github/workflows/n4-nightly.yml`. Nothing is published: every build is a
workflow artifact kept for 14 days. The workflow:

1. Rebases `main` onto `upstream/main` (pingdotgg/t3code) with `scripts/n4/rebase.ts`, which also
   remakes the translation catalog commit on top (see [Translations](#translations)). When
   upstream edits the lines next to a first-line N4 import, the script keeps upstream's side and
   puts N4's imports back on top. Any other conflict fails the run and opens an issue in this fork.
2. Runs the typecheck and the N4 tests.
3. Rebrands the checkout with `scripts/n4/rebrand.ts`.
4. Builds the desktop app unsigned (Linux AppImage and .deb, Windows NSIS, macOS dmg), an
   Android release APK, and an unsigned iOS `.ipa` for SideStore or AltStore.
5. Pushes the rebased `main` with `--force-with-lease`, only when everything above passed.

## One-time setup

### Enable the schedule

GitHub disables scheduled workflows in forks. Open **Actions** in the fork, enable workflows, then
run **N4 nightly** once with **Run workflow**.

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

### Push token

Upstream commits change files under `.github/workflows`, and the default `GITHUB_TOKEN` may not
push those. Create a fine-grained personal access token for this fork only, with **Contents:
read and write** and **Workflows: read and write**, and save it as the `N4_PUSH_TOKEN` secret.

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

Upstream rewrites the catalogs in `apps/{web,mobile}/src/i18n/translations` almost daily, so N4
commits never touch them. N4's translations live in `n4/i18n/<app>/<locale>.json` under the same
keys, with the English in `en.json`. The stack's top commit, `chore(n4): regenerate translation
catalogs`, is only ever made by `scripts/n4/rebase.ts`: it runs `scripts/n4/i18n.ts`, which runs
`gt generate` and merges `n4/i18n` in. A string whose key changed is matched by its English.

To add N4 strings: run `vp run i18n:generate` in the app, translate the new keys in the catalogs,
run `node scripts/n4/i18n.ts collect` to copy them into `n4/i18n`, and commit only `n4/i18n` with
the change (`git checkout -- apps/*/src/i18n/translations`). Then remake the top commit in place
with `node scripts/n4/rebase.ts --onto "$(git merge-base HEAD upstream/main)"`.

To resolve a nightly conflict by hand: `git rebase -i upstream/main`, drop the generated commit,
resolve, then run `node scripts/n4/rebase.ts` to remake it.

## Building locally

```sh
N4_BUILD=1 node scripts/n4/rebrand.ts     # rewrites this checkout; run it in a throwaway worktree
vp run dist:desktop:linux
```

Never commit the rebranded tree.
