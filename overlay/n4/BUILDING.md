# Building N4 Code

N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.

N4's source lives in the `n4-code` repo as overlay and patches on pinned upstream commits; a
buildable tree like this one is made from it with `node tools/materialize.ts <dir>`. The repo
layout and tools are in [DEVELOPING.md](https://github.com/neko782/n4-code/blob/main/docs/DEVELOPING.md); versions, channels, CI, release
assets, the Android keystore and first-time setup are in [RELEASING.md](https://github.com/neko782/n4-code/blob/main/docs/RELEASING.md). Installing and pairing: the
[n4-code README](https://github.com/neko782/n4-code#install).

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
`upstream.lock`. A patch that must differ on the stable channel: see DEVELOPING.md.

## n4-meet directory

Servers reach devices off the LAN through a Cloudflare quick tunnel whose hostname changes on every
restart; paired devices find the new hostname in the n4-meet directory named by `meetUrl` in
`packages/n4-build/src/brand.ts` (N4's is `https://n4-meet.uwunya.org`). A fork that ships its own
builds deploys `infra/n4-meet` to its own free Cloudflare account and changes `meetUrl`; an empty
`meetUrl` leaves devices with the LAN or an address you type. See
[infra/n4-meet](../infra/n4-meet/README.md).

## Changing names and IDs

Names, bundle IDs (`org.uwunya.n4code` for the desktop app, iOS and Android), the URL scheme
(`n4code`), `meetUrl` and `webAppUrl` live in `packages/n4-build/src/brand.ts`. A fork that distributes builds
changes them there. Icons and the wordmark come from `n4/assets/`.

## Translations

Upstream rewrites the catalogs in `apps/{web,mobile}/src/i18n/translations` almost daily, so
`n4-code` never stores them (nor `pnpm-lock.yaml`). N4's translations live in
`n4/i18n/<app>/<locale>.json` under the same keys, with the English in `en.json`. Materialize runs
`scripts/n4/i18n.ts`, which runs `gt generate` and merges `n4/i18n` in, and commits the result as
`n4: generated`. A string whose key changed is matched by its English.

To add N4 strings: run `vp run i18n:generate` in the app, translate the new keys in the catalogs,
run `node scripts/n4/i18n.ts collect` to copy them into `n4/i18n`, then export. Export skips the
catalogs, so only `n4/i18n` reaches `n4-code`.

## OpenSSL

The gateway channel is OpenSSL's TLS 1.3 (`packages/n4-tls`). Every native build uses OpenSSL 3.5
LTS from the official tarball, pinned by version and SHA-256 in
`packages/n4-tls/scripts/build-openssl.ts`, built static with `perl` and `make` (`nmake` under a
Visual Studio developer prompt on Windows) into `packages/n4-tls/out/`. To move to a new 3.5.x
release, change the version and hash there.

- **Desktop:** `node packages/n4-tls/scripts/build-addon.ts <platform>-<arch>` builds OpenSSL and
  the Electron addon; the desktop build refuses to package without it.
- **Android:** the module's Gradle build runs `build-openssl.ts` for each ABI with the NDK Gradle
  uses. Nothing to do by hand.
- **iOS:** on macOS run `node packages/n4-tls/scripts/build-openssl.ts ios-xcframework` before
  `pod install` (or `expo prebuild`); the podspec fails without it.
- **Web app:** `node packages/n4-tls/scripts/build-wasm.ts` with Emscripten's `emcc` on PATH;
  `scripts/n4/build-web.ts` runs it.
- **Policy tests:** `node packages/n4-tls/scripts/build-openssl.ts cli` builds the same release's
  `openssl` command into `packages/n4-tls/out/openssl-cli/bin`. The `s_client`/`s_server` tests use
  it (or `N4_OPENSSL_CLI`) before the one on PATH, and skip when none is 3.5 or newer.

## Building locally

```sh
N4_BUILD=1 node scripts/n4/rebrand.ts     # rewrites this checkout; run it in a throwaway tree
node packages/n4-tls/scripts/build-addon.ts linux-x64
vp run dist:desktop:linux
N4_BUILD=1 node scripts/n4/build-web.ts --channel nightly --version 0.0.0   # the web app, apps/web/dist
```

Never export or commit the rebranded tree.
