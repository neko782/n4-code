# @t3tools/n4-gateway

The only way into an N4 server from off the machine. The server's own HTTP/WS listener is pinned
to `127.0.0.1` (`n4LoopbackConfig` in `@t3tools/n4-build`); the gateway listens publicly
(`N4_GATEWAY_HOST`, default `0.0.0.0`; `N4_GATEWAY_PORT`, default 3774) and forwards authenticated
devices to that loopback listener.

## Shape

```
app ──TCP──▶ client proxy 127.0.0.1:<port> ══ WebSocket carrying Noise ══▶ gateway ──TCP──▶ server 127.0.0.1
```

- **Byte streams, not HTTP.** Every TCP connection the app opens to the client proxy becomes one
  stream, piped unchanged to the server's loopback port. HTTP keep-alive, WebSocket upgrades, and
  SSE all work, and the `Host` header the server sees is the client proxy's, so URLs the server
  builds (DPoP `htu`, OAuth, pairing links) point back at the proxy.
- **Upstream auth is untouched.** A Noise session proves the device is paired; every request
  inside it still authenticates with the normal session, ticket, or DPoP credentials. Loopback
  peers get no extra trust in the server.
- **One carrier message, one Noise message.** The first client message is Noise message 1, the
  first gateway message is message 2, and everything after is a transport message. See
  `@t3tools/n4-noise` for the protocol.

## Gateway rules

- Plain HTTP to the public port gets no response. A WebSocket upgrade gets `101` and nothing else
  until the device's static key is on the allowlist (`N4Devices.authorize`); an unknown key,
  paused remote access, or any malformed handshake is dropped without a close frame.
- The session counts as established (and the device as seen) only after the first transport frame
  decrypts, because a replayed message 1 still produces a message 2.
- Revoking a device must also call `closeSessions` so live sessions end immediately.

## Pairing

A pairing code is `n4pair:` + base32 of a single-use 32-byte secret, valid for 10 minutes and only
while remote access is not paused. Everything the device learns comes from the secret:

1. **Find the gateway.** On the LAN the device broadcasts `"N4D1" ‖ lookup` to UDP
   `N4_DISCOVERY_PORT` (3775). The lookup id and the reply key are HKDF-BLAKE2b of the secret, so
   only a server holding the code answers, with the gateway port sealed by ChaCha20-Poly1305. A
   paired device asks the same way with the directory key it got at pairing. Otherwise it uses
   n4-meet or an address the user typed.
2. **Prove the code.** A WebSocket to `/pair/<lookup id>` runs `NNhfs+psk0` with a PSK derived from
   the secret. The first device that completes the handshake spends the code, whether or not the
   rest succeeds.
3. **Exchange identities.** Inside the channel the device sends `{name, publicKey}`; the server
   adds it to the allowlist with a fresh PSK and replies with its static key, that PSK, the
   n4-meet directory key, and a one-time upstream pairing credential. The device redeems the
   credential through its first `IKhfs+psk2` session like any other paired client.

## Off the LAN: tunnel and n4-meet

The server makes the gateway public with a Cloudflare quick tunnel by default (`N4_TUNNEL=off`
turns it off), or the user's named tunnel with `N4_TUNNEL_TOKEN` and `N4_TUNNEL_HOSTNAME`, plus any
address in `N4_PUBLIC_URL` (comma-separated). cloudflared is upstream's pinned, checksum-verified
release, installed on first use. The tunnel carries only Noise frames.

Quick-tunnel hostnames change on every restart, so the server publishes its public URLs to the
n4-meet directory (`N4_MEET_URL`, default `N4_BRAND.meetUrl`; empty turns it off). Each record
sits under a self-certifying id, the BLAKE2b hash of an Ed448 key derived from the secret, so the
directory can check writes without accounts. The URLs inside are sealed with a key derived from
the same secret. The server writes the directory-key record when its URLs change, when remote
access is paused (a withdrawal) or resumed, and weekly; and a pairing-code record while a code is
pending. Devices look up only after the LAN finds nothing, and a saved server's proxy looks it up
again when a connect fails, then retries at the new address.

The directory sees which ids are written and read and from where, never the hostname. A paired
device holds the directory key, so it could overwrite the record; the Noise handshake still
authenticates the server, so the worst it can do is make lookups fail.

Upstream sessions created this way keep the normal paired-client subject so they renew; their
client label ends in `· N4 <fingerprint>`, which is how revoking the device finds and revokes them.

Device control lives at `/api/n4/*` (`src/api.ts`) behind the server's normal session auth:
listing needs `access:read`; pairing, renaming, revoking and pausing need `access:write`.

## Stream protocol

Each transport plaintext is `type (u8) ‖ stream id (u32 BE) ‖ body`.

| Type | Name      | Body            | Notes                                                    |
| ---- | --------- | --------------- | -------------------------------------------------------- |
| 1    | Open      | —               | Client only; odd ids, strictly increasing. Max 128 open. |
| 2    | Data      | bytes (≤ 65514) | Counts against the receiver's window.                    |
| 3    | Credit    | u32             | Returns window once data reached the socket.             |
| 4    | End       | —               | Half-close; a stream ends when both sides sent End.      |
| 5    | Reset     | —               | Abort; also the answer to an Open over the limit.        |
| 6/7  | Ping/Pong | opaque          | Client pings every 20 s; idle sessions close.            |

Each stream starts with a 256 KiB window per direction. A sender that runs out of credit pauses
its socket; a receiver that gets more than it granted, an Open for a reused id, or any frame that
fails to decrypt tears the whole session down.

## Leak test

`src/leak.test.ts` starts a real N4 server, sends a paired device's authenticated HTTP and
WebSocket traffic through a capturing relay, and rebuilds the device's handshake from its seeded
randomness to decrypt every captured message. It fails if any byte after the upgrade is not part
of a Noise message, if a credential appears in the raw capture, or if the server listens beyond
loopback anywhere but the gateway over TCP. `src/pairing.test.ts` pairs, discovers, revokes and
pauses against a real server, and pairs and reconnects through a stand-in n4-meet directory.
