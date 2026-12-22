# @t3tools/n4-gateway

The only way into an N4 server from off the machine. The server's own HTTP/WS listener is pinned
to `127.0.0.1` (`n4LoopbackConfig` in `@t3tools/n4-build`); the gateway listens publicly
(`N4_GATEWAY_HOST`, default `0.0.0.0`; `N4_GATEWAY_PORT`, default 4774) and forwards authenticated
devices to that loopback listener.

## Shape

```
app ──TCP──▶ client proxy 127.0.0.1:<port> ══ WebSocket carrying TLS 1.3 ══▶ gateway ──TCP──▶ server 127.0.0.1
```

- **Byte streams, not HTTP.** Every TCP connection the app opens to the client proxy becomes one
  stream, piped unchanged to the server's loopback port. HTTP keep-alive, WebSocket upgrades, and
  SSE all work, and the `Host` header the server sees is the client proxy's, so URLs the server
  builds (DPoP `htu`, OAuth, pairing links) point back at the proxy.
- **Upstream auth is untouched.** A TLS session proves the device is paired; every request inside
  it still authenticates with the normal session, ticket, or DPoP credentials. Loopback peers get
  no extra trust in the server.
- **TLS over a WebSocket.** Binary WebSocket messages carry raw TLS records in either direction,
  in pieces of at most 64 KiB that need not align with records; the WebSocket adds nothing but
  framing. The channel is
  `@t3tools/n4-tls`: TLS 1.3, external PSK with `psk_dhe_ke` over `SecP384r1MLKEM1024`,
  `TLS_CHACHA20_POLY1305_SHA256`, no certificates, tickets or early data. Its README explains each
  choice. Inside TLS every message is `length (u32 BE) ‖ payload`.

## Web app

A browser can't listen on loopback or open UDP sockets, so [`src/web`](src/web) puts the app's end in
the page: each server gets a stand-in address, `https://<device id>.n4.invalid`, and `fetch` and
`WebSocket` for it run HTTP/1.1 and RFC 6455 over streams of the same TLS session
(`createProxySessions`). A service worker (`apps/web/n4-sw.js`) hands the page what the browser loads
itself, such as images. Sandboxed frames bypass service workers, so `apps/web/src/n4/DocumentFrame.tsx`
fetches an HTML preview, inlines the files beside it and shows it through `apps/web/n4-frame.html`.
The gateway and the server are unchanged. The server sees the stand-in host
and `X-Forwarded-Proto: https`, so its URLs and DPoP checks match the page's.

- Servers are found through n4-meet or a typed address, never the LAN. A page served over HTTPS may
  only open `wss:`, so it reaches a server through its tunnel (or on the same machine).
- Keys live in the browser's IndexedDB, readable by any script of the site's origin. The site is
  its own origin, allows no scripts but its own (CSP), and is trusted the way an installed app is,
  except that it can change on every visit.

## Gateway rules

- Plain HTTP to the public port gets no response. A WebSocket upgrade gets `101` and then only the
  TLS handshake. The PSK identity is the device id; an unknown or revoked id, a wrong PSK, paused
  remote access, or any other handshake failure ends in the same TLS alert (an unknown id is
  checked against a random PSK, so it fails exactly like a wrong one), then the socket drops
  without a close frame. A connection that sends no ClientHello within 3 seconds is dropped, and
  when too many handshakes are pending the oldest one makes room.
- The handshake itself proves the device holds its PSK (the client's Finished is checked before
  the server has a session), so the device counts as seen once it completes.
- Revoking a device deletes its PSK and calls `closeSessions`, so live sessions end immediately and
  the next handshake fails. Tickets are off, so no earlier session can resume without the PSK.
- The PSK identity travels in the clear: an observer on the path learns which paired device is
  connecting (a random UUID), never its key or traffic.

## Pairing

A pairing code is `n4pair:` + base32 of a single-use 32-byte secret, valid for 10 minutes and only
while remote access is not paused. Everything the device learns comes from the secret:

1. **Find the gateway.** On the LAN the device broadcasts `"N4D2" ‖ lookup ‖ nonce` to UDP
   `N4_DISCOVERY_PORT` (3775). The lookup id and the reply key are HKDF-BLAKE2b of the secret, so
   only a server holding the code answers, with the gateway port sealed by ChaCha20-Poly1305 and
   bound to the request's random nonce, so a recorded reply can't answer a later lookup. A
   paired device asks the same way with the directory key it got at pairing. Otherwise it uses
   n4-meet or an address the user typed.
2. **Prove the code.** A WebSocket to `/pair/<lookup id>` runs one TLS handshake whose PSK is
   `HKDF-BLAKE2b(secret, "n4code pairing psk")` and whose identity is the lookup id. The device
   then sends `{name, commit}` within a few seconds, with `commit = BLAKE2b-256("n4code pairing
   commit" ‖ nD)` for 32 random bytes `nD`. That message spends the code (if it hasn't expired),
   whether or not the rest succeeds; a connection that never sends it leaves the code valid.
3. **Confirm on both ends.** The server answers `{nonce: nS}`, the device reveals `{nonce: nD}`,
   and the server drops it unless `nD` matches the commitment. Each end shows six digits: the
   first 8 bytes of BLAKE2b keyed with the TLS 1.3 exporter (label `EXPERIMENTAL-n4code-pairing`,
   32 bytes) over `nD ‖ nS`, as a big-endian number mod 10^6. The server asks its owner to allow
   that name with that code. Someone else holding the secret can relay a device's handshake, but
   the two TLS sessions then give different codes, and it can't steer them together: the exporter
   covers the transcript only up to the server's Finished, so a relay playing the server could
   grind its handshake offline, but `nD` (fixed by the commitment, revealed only after `nS`)
   enters the code too. Deny, 60 s without an answer, the device disconnecting, or pausing remote
   access end the request (`{refused}` or a closed connection); nothing is stored.
4. **Get credentials.** Once allowed, the server creates a random device id and a fresh 32-byte
   PSK, stores the device and replies with them, the n4-meet directory key, and a one-time
   upstream pairing credential. The device saves them, then sends `{ok}`. Only then does the owner
   see "paired"; without `{ok}` within a few seconds the server forgets the device again and
   reports the pairing as failed. The device redeems the credential through its first session
   like any other paired client.

Owners answer in the app (a prompt over any screen on web and desktop, the pairing card on
mobile), with `n4 pair`, which waits for the device and asks y/N, or with
`n4 pairing list|allow|deny`. Any session with `access:write` can answer, including a paired
device's. There is deliberately no MCP tool, so an agent can't be talked into approving a device.

Both ends show a device by its fingerprint, the first 8 bytes of BLAKE2b keyed with the PSK over
`"n4code device fingerprint " ‖ device id`. It needs no key pair, both ends can compute it, it
changes when a device pairs again, and it reveals nothing about the PSK.

Devices and PSKs live in the server's secret store (`n4-devices`); clients keep theirs in Electron
`safeStorage` (desktop) or the OS keystore (mobile). Stores from the Noise gateway are dropped with
a warning: those devices pair again.

## Off the LAN: tunnel and n4-meet

The server makes the gateway public with a Cloudflare quick tunnel by default (`N4_TUNNEL=off`
turns it off), or the user's named tunnel with `N4_TUNNEL_TOKEN` and `N4_TUNNEL_HOSTNAME`, plus any
address in `N4_PUBLIC_URL` (comma-separated). cloudflared is upstream's pinned, checksum-verified
release, installed on first use. The tunnel carries only TLS records.

cloudflared prints a quick tunnel's URL, and even "Registered tunnel connection", well before the
tunnel works: measured from the URL, Cloudflare took 5 to 105 s to create the hostname and stop
answering 530. So the server publishes the URL only once a WebSocket it opens through the tunnel
comes back to the gateway. The probe dials `trycloudflare.com` under the new hostname, because
looking the hostname up too early makes resolvers remember for a minute that it doesn't exist,
including one the phone may share. After 90 s the URL is published unconfirmed, for networks that
can't reach their own public address, and codes stay `nearbyOnly` until a probe succeeds.

Quick-tunnel hostnames change on every restart, so the server publishes its public URLs to the
n4-meet directory (`N4_MEET_URL`, default `N4_BRAND.meetUrl`; empty turns it off). Each record
sits under an id that is the BLAKE2b hash of a write token derived from the secret, so the
directory can check writes without accounts. The URLs inside are sealed with a separate key
derived from the same secret (`src/meet.ts`). The server writes the directory-key record when its URLs change, when remote
access is paused (a withdrawal) or resumed, and weekly; and a pairing-code record while a code is
pending. A new code is handed out only once the tunnel answers and its record is written, so a
device's single lookup finds it; after about 100 s it is handed out anyway, flagged `nearbyOnly`
(LAN or a typed address). Devices look up only after the LAN finds nothing, and a saved server's proxy looks it up
again when a connect fails, then retries at the new address.

The directory sees which ids are written and read and from where, never the hostname. A paired
device holds the directory key, so it could overwrite the record; the TLS handshake still
authenticates the server through the PSK, so the worst it can do is make lookups fail. The Worker
refuses a sequence number more than an hour ahead of its clock, and the server takes a refused
write as a failure and writes past the held record, so such a record lasts at most about an hour.

Revoking a device also rotates the directory key: the server withdraws the old record, announces
under the new key, and sends the new key to every connected device as a control message. A device
that was offline still holds the old key; it reaches the server on the LAN (the server keeps
answering LAN discovery for its last few keys) or at its saved or a typed address, and gets the new
key when its session opens. Until then n4-meet can't find the server for it. A revoked device keeps
an old key that no longer names a live record.

Upstream sessions created this way keep the normal paired-client subject so they renew; their
client label ends in `· N4 <fingerprint>`, which is how revoking the device finds and revokes them.
A device that creates or allows another device's code becomes its parent, and revoking a device
revokes the devices it paired with it. Upstream records no issuer for its own pairing credentials,
so in N4 builds a paired device's session can't mint them and no credential may take an N4 label.
A pairing the device never confirms is revoked in full, its unredeemed credential included.

Device control lives at `/api/n4/*` (`src/api.ts`) behind the server's normal session auth:
listing needs `access:read`; pairing, renaming, revoking and pausing need `access:write`.

## Stream protocol

Each message inside TLS is `type (u8) ‖ stream id (u32 BE) ‖ body`.

| Type | Name      | Body            | Notes                                                    |
| ---- | --------- | --------------- | -------------------------------------------------------- |
| 1    | Open      | —               | Client only; odd ids, strictly increasing. Max 128 open. |
| 2    | Data      | bytes (≤ 65531) | Counts against the receiver's window.                    |
| 3    | Credit    | u32             | Returns window once data reached the socket.             |
| 4    | End       | —               | Half-close; a stream ends when both sides sent End.      |
| 5    | Reset     | —               | Abort; also the answer to an Open over the limit.        |
| 6/7  | Ping/Pong | opaque          | Both sides ping every 20 s; a Pong echoes the body.      |
| 8    | Control   | JSON            | Gateway only, stream 0: a rotated directory key.         |

Each stream starts with a 256 KiB window per direction. A sender that runs out of credit pauses
its socket; a receiver that gets more than it granted, an Open for a reused id, or any malformed
frame tears the whole session down. A TLS alert or a failed record does the same.

A client closes a session after 50 s of silence, a gateway after 5 minutes, so a phone whose app the
OS paused can return to it. A client that was paused itself (an app resume, a laptop waking) first
sends a Ping of its own and closes the session only if that goes unanswered for 2 s.

Android cuts a background app off the network within seconds and destroys its sockets. The mobile
app's `modules/n4-background` therefore runs a `shortService` foreground service for about 3 minutes
after the app leaves the screen, if a session is open. iOS has no counterpart.

## Leak test

`src/leak.test.ts` starts a real N4 server, sends a paired device's authenticated HTTP and
WebSocket traffic through a capturing relay, and parses every captured byte as TLS records. It
fails if anything after the upgrade is not a TLS record, if the ClientHello offers anything but TLS
1.3, `SecP384r1MLKEM1024`, ChaCha20-Poly1305 and `psk_dhe_ke`, or offers early data, if the server
does not pick the PSK and the hybrid key share, if a credential or the PSK appears in the capture,
or if the server listens beyond loopback anywhere but the gateway over TCP. `src/pairing.test.ts`
pairs, discovers, revokes (including key rotation and lockout) and pauses against a real server,
and pairs and reconnects through a stand-in n4-meet directory.
