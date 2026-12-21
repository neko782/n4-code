# N4 Code

> **N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.**

N4 Code is [T3 Code](https://github.com/pingdotgg/t3code), the GUI for coding agents (Codex,
Claude Code, Cursor, OpenCode and more), rebuilt so you can reach your machine from your phone or
another computer without trusting anyone in between.

- **End-to-end encrypted.** Every byte between your devices and your server travels inside a
  TLS 1.3 channel (OpenSSL) that only the two ends can read. The server itself listens only on your
  own machine.
- **Post-quantum.** Sessions combine ECDH P-384 with ML-KEM-1024, so recorded traffic stays private
  even against a future quantum computer.
- **Pair with a QR code.** Scan a one-time code once; after that the device is known by its key.
  List, rename, pause or unpair devices at any time.
- **Works anywhere.** Devices find the server on your network, or through a free Cloudflare tunnel
  when you are away. The tunnel only ever sees encrypted bytes.
- **Runs in the browser too.** The [web app](https://n4.uwunya.org) needs no install and uses the same
  encrypted channel.
- **No account.** No sign-in, no analytics, and nothing calls T3's services. Your data lives in
  `~/.n4`, apart from any T3 Code install.

## Install

Downloads are on the [Releases page](https://github.com/neko782/n4-code/releases). Pick
**Latest** for the stable channel.

| Platform | Download                       | Notes                                                                                          |
| -------- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| Windows  | `N4-Code-<version>-x64.exe`    | Unsigned: on the SmartScreen warning choose **More info → Run anyway**. Updates install itself. |
| macOS    | `N4-Code-<version>-arm64.dmg`  | Unsigned: see below. N4 Code tells you when an update is out; download it from the release.     |
| Linux    | `N4-Code-x86_64.AppImage`      | `chmod +x` it and run it. It updates itself in place.                                          |
| Android  | `N4-Code-<version>.apk`        | Allow installs from your browser when asked. N4 Code downloads and verifies updates for you.    |
| iOS      | SideStore or AltStore source   | See below.                                                                                     |
| Web      | [n4.uwunya.org](https://n4.uwunya.org) | Nothing to install. See below.                                                         |

**macOS.** The app is not notarized, so the first launch is blocked. Open it once with
right-click → **Open**, or run `xattr -dr com.apple.quarantine "/Applications/N4 Code.app"`.

**iOS.** Install [SideStore](https://sidestore.io) or [AltStore](https://altstore.io), then add
this source:

```
https://github.com/neko782/n4-code/releases/latest/download/sidestore-stable.json
```

Your Apple ID signs the app, and the store refreshes and updates it. Home screen widgets, Live
Activities and push notifications are not available in this build. N4 Code also shows a notice
when a new version is out.

**Web.** [n4.uwunya.org](https://n4.uwunya.org) connects a browser to a computer that already runs N4
Code, with the same end-to-end encryption as the apps: the site only delivers the app and never sees
your data. It reaches your computer through its tunnel, so keep that on. Two things to know:

- You trust the site each time you open it, since it sends the code that holds your keys. The
  installed apps don't have that weakness.
- The keys stay in that browser. Clearing its site data unpairs it, so don't pair a browser you share.

Choose **Settings → General** to switch the web app between stable and nightly.

## Pair a device

1. On the computer running N4 Code, open **Settings → Sharing & access**, turn on remote access
   and choose **Pair a device**. A QR code and an `n4pair:` code appear; they work once, for about
   ten minutes.
2. On your phone, open N4 Code, choose **Pair with a server** and scan the code (or paste it). On
   another computer, open the code in its N4 Code, or paste it into the
   [web app](https://n4.uwunya.org).
3. The device finds the server on your network or through its tunnel and shows a six-digit code.
   The computer asks whether to allow the device and shows its code too. Allow only if the two
   codes match; a different code means someone else is in the middle.

## Work on another machine over SSH

In the desktop app, add an environment and choose SSH. N4 Code downloads its server to that machine's
`~/.n4` and starts it; Linux (x64, arm64) and Apple silicon Macs work, and need only `tar` and `curl`
or `wget`.

To set up the server yourself, unpack `n4-<version>-<platform>-<arch>.tar.gz` from the release and run
`./n4 install` in its folder. That copies it to `~/.n4` and adds the `n4` command, so you can delete
the folder. Then run `n4 service install` to keep the server running in the background, and `n4 pair`
to pair a device. `n4 devices list` and `n4 remote pause` control access. To try it without
installing, run `./n4 serve`, then `./n4 pair` in a second terminal.

## Stable and nightly

- **Stable** follows T3 Code's stable releases, with N4's changes on top. Versions look like
  `0.1.15-n4.1`. This is the right choice for most people.
- **Nightly** follows T3 Code's latest code every day. Versions look like
  `0.1.16-nightly.20261210.4000123` and are marked **Pre-release**. Expect rough edges. The iOS
  source for nightly is
  `https://github.com/neko782/n4-code/releases/download/update-feed/sidestore-nightly.json`.

The desktop and Android apps update within the channel they were installed from. Switch channel
by installing a build from the other one.

## License and trademarks

N4's own additions, everything in this repository, are under the 0BSD license; see
[LICENSE](LICENSE). The apps and builds also contain T3 Code, which is MIT licensed by T3 Tools Inc.;
its notice is in [LICENSE-T3CODE](LICENSE-T3CODE) and ships inside every build, next to the notices
of the other open source software N4 Code includes (Settings → Open source licenses). T3 Code's
name and logos belong to T3 Tools, Inc. and are not used here; see
[TRADEMARK.md](https://github.com/pingdotgg/t3code/blob/main/TRADEMARK.md).

Building, contributing and releasing: [docs/DEVELOPING.md](docs/DEVELOPING.md) and
[docs/RELEASING.md](docs/RELEASING.md).
