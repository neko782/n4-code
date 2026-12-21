# @t3tools/n4-tls

The secure channel between an N4 device and the N4 gateway: standard TLS 1.3 from OpenSSL, with an
external pre-shared key and a hybrid post-quantum key exchange. N4 writes no cryptography of its
own here; this package configures OpenSSL and moves bytes.

## Policy

One definition, [`src/config.ts`](src/config.ts), used by every backend:

| Setting        | Value                                       | Why                                                                                              |
| -------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Version        | TLS 1.3 only                                | No legacy handshakes or renegotiation.                                                           |
| Key exchange   | `psk_dhe_ke` with `SecP384r1MLKEM1024` only | Forward secrecy that holds if either ECDH P-384 or ML-KEM-1024 holds. Never `psk_ke` (no FS).    |
| Cipher suite   | `TLS_CHACHA20_POLY1305_SHA256` only         | Node's legacy `pskCallback` binds the PSK to SHA-256, so AES-256-GCM-SHA384 can't be used there. |
| Authentication | The external PSK alone; no certificates     | Both ends are paired; the PSK proves both. A peer that presents a certificate is refused.        |
| Tickets        | `SSL_OP_NO_TICKET`, no session cache        | A stateless ticket resumes without the PSK, so revoking a device would not lock it out.          |
| Early data     | Off                                         | No 0-RTT replay surface.                                                                         |

The native driver sends no tickets. A `node:tls` server still sends one stateful ticket (a session
id), but with no session cache on either end nothing can resume from it, with or without the PSK.

After every handshake both ends check that the PSK was used, no certificate was seen, and the
negotiated group and suite are the ones above. A handshake with no group is `psk_ke` and fails the
check. The one exception is a `node:tls` server, which can't report its group; there OpenSSL itself
refuses `psk_ke` (its default leaves `SSL_OP_ALLOW_NO_DHE_KEX` off) and any other group, because
only one is configured.

The PSK identity is the device id (a random UUID) and travels in the clear in the ClientHello, so a
network observer can tell which paired device is connecting, though not to what or with which key.

## Exporter

Every backend exposes the TLS 1.3 exporter (RFC 8446 §7.5) on a finished connection: a printable
label of up to 64 characters, no context (node:tls passes an empty one, which TLS 1.3 treats the
same), up to 64 bytes. Both ends of one connection get the same bytes and no other connection does,
which is what pairing's confirmation code rests on. The C driver refuses to export after a fatal
error or a shutdown.

## Backends

- **`node:tls`** ([`src/node.ts`](src/node.ts)) for plain Node: the CLI and headless servers. It
  needs a Node linked against OpenSSL ≥ 3.5 (`process.versions.openssl`) for the ML-KEM group.
- **Native** ([`src/native.ts`](src/native.ts)) over [`native/n4tls.c`](native/n4tls.c), a small C
  driver of OpenSSL's SSL API through memory BIOs, wrapped three ways:
  - a Node-API addon for Electron (whose own TLS is BoringSSL, without the group or external PSKs):
    the desktop's loopback proxy and the gateway when the desktop hosts the server. The desktop
    sets `N4_TLS_ADDON` to its path; `defaultNodeBackend()` picks it under Electron.
  - an Expo module for Android (JNI, [`android/`](android)) and iOS (Swift, [`ios/`](ios)), client
    only. The mobile app loads it with `requireNativeModule("N4Tls")`.
- **WebAssembly** ([`src/wasm.ts`](src/wasm.ts)) for the web app, client only: the same C driver and
  the same OpenSSL, compiled by [`scripts/build-wasm.ts`](scripts/build-wasm.ts) into one module
  without generated JavaScript. OpenSSL is seeded from `crypto.getRandomValues` alone. WebAssembly
  promises no constant-time execution, so timing protection is weaker here than in native builds.

OpenSSL is 3.5 LTS built from the official tarball, pinned by version and SHA-256 in
[`scripts/build-openssl.ts`](scripts/build-openssl.ts), with only TLS 1.3 code paths needed (no
legacy protocols, engines, or config loading). It links statically with hidden symbols: the addon
exports only its two Node-API entry points (`native/node/exports.map`, `-Bsymbolic`, macOS
`exported_symbol`), so it cannot collide with Electron's BoringSSL. `src/electron.test.ts` proves
that in a real Electron.

## Building

```sh
node scripts/build-openssl.ts linux-x64            # out/openssl/<target>; any target in the script
node scripts/build-addon.ts [linux-x64]            # out/addon/<platform>-<arch>/n4tls.node
node scripts/build-wasm.ts                         # out/wasm/n4tls.wasm; needs Emscripten's emcc
node scripts/build-openssl.ts ios-xcframework      # macOS only, before `pod install`
```

The Android module's Gradle build runs `build-openssl.ts` for its ABIs itself (needs `perl`,
`make` and the NDK). Desktop packaging (`scripts/n4/desktop-tls.ts`) ships the addon as
`<resources>/n4-tls/n4tls.node` and fails if it was not built.

## Tests

`src/conformance.test.ts` runs every backend pair and each backend against `openssl s_client` /
`s_server` (when the CLI is ≥ 3.5): the policy is negotiated; another group, `psk_ke`, AES-only,
TLS 1.2, a wrong PSK, an unknown identity and a server certificate are refused; a ticket from a
revoked device can't resume; no early data is accepted; both ends export the same keying
material, which matches `s_server -keymatexport`. Addon cases run when `out/addon` holds a
build for this machine, and the WebAssembly client's when `out/wasm` holds one.
