# n4-meet

A tiny directory that tells paired N4 devices where their server's gateway is now. It runs on the
Cloudflare Workers free plan: one Worker and one SQLite-backed Durable Object. It stores only
sealed blobs under opaque ids, so it never learns hostnames, servers or devices. The record format
is in `packages/n4-gateway/src/meet.ts`. The README there covers what the directory can and can't
see.

## API

- `GET /v1/<id>` returns `seq (u64) ‖ sealed blob`, or 404.
- `PUT /v1/<id>` takes `write token (32 bytes) ‖ seq (u64) ‖ ttl seconds (u32) ‖ blob`. The
  Worker stores it only if `BLAKE2b-128(token) == id`. A write gets 409 if its `seq` isn't newer
  than the live record's, or is more than an hour (`MEET_MAX_SEQ_SKEW_MS`) ahead of the Worker's
  clock; the 409 body is the `seq` it holds (u64, 0 for none), so a writer can resync past it. A
  ttl of 0 withdraws the record and keeps a tombstone so a replay can't restore it. Blobs are at
  most 1 KiB and ttls at most 31 days. An hourly alarm sweeps expired rows.

Any holder of a secret can write its record, so a paired device could write a huge `seq` to block
the server's later writes. The clock bound limits that to an hour: the server reads the held `seq`
from the 409 and retries past it, at once or when the Worker's clock allows.

Abuse limits, kept in the Durable Object so they cost nothing extra on the free plan: 30 `PUT`s an
hour per client address (`CF-Connecting-IP`, IPv6 by /64; 429 beyond), and at most 50,000 records
(507 for a new id when full). Both live in `src/directory.ts`.

The token is `HKDF-BLAKE2b(secret, "n4-meet write")` and the blob key
`HKDF-BLAKE2b(secret, "n4-meet blob")`, so learning a token (the Worker sees it) lets someone
overwrite or withdraw that one record but never read or forge its URLs. One hash per write keeps
every request far inside the free plan's 10 ms CPU limit.

## Deploy

N4's own builds use `https://n4-meet.uwunya.org`, deployed from this folder with:

```sh
cd infra/n4-meet
bunx wrangler@4 login
bunx wrangler@4 deploy --domain n4-meet.uwunya.org
```

`--domain` attaches a custom domain on a zone in the same Cloudflare account; it is not in
`wrangler.jsonc`, so a fork deploys its own copy with its own domain, or without `--domain` to get
`https://n4-meet.<account>.workers.dev`. Put that URL in `meetUrl` in
`packages/n4-build/src/brand.ts` before building. Servers and desktop clients can override it with
`N4_MEET_URL`.

Check a deploy: `GET /v1/<32 hex>` for an unknown id answers 404 and a `PUT` with a wrong token
answers 403. `node packages/n4-gateway/scripts/live-meet.ts [url]` then runs a real server in a
throwaway home against it: it announces, a device pairs and connects through the lookup, and the
record is withdrawn.
