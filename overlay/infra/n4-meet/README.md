# n4-meet

A tiny directory that tells paired N4 devices where their server's gateway is now. It runs on the
Cloudflare Workers free plan: one Worker and one SQLite-backed Durable Object. It stores only
sealed blobs under opaque ids, so it never learns hostnames, servers or devices. The record format
is in `packages/n4-gateway/src/meet.ts`. The README there covers what the directory can and can't
see.

## API

- `GET /v1/<id>` returns `seq (u64) ‖ sealed blob`, or 404.
- `PUT /v1/<id>` takes `write token (32 bytes) ‖ seq (u64) ‖ ttl seconds (u32) ‖ blob`. The
  Worker stores it only if `BLAKE2b-128(token) == id`. Writes with an older `seq` get 409. A ttl
  of 0 withdraws the record and keeps a tombstone so a replay can't restore it. Blobs are at most
  1 KiB and ttls at most 31 days. An hourly alarm sweeps expired rows.

The token is `HKDF-BLAKE2b(secret, "n4-meet write")` and the blob key
`HKDF-BLAKE2b(secret, "n4-meet blob")`, so learning a token (the Worker sees it) lets someone
overwrite or withdraw that one record but never read or forge its URLs. One hash per write keeps
every request far inside the free plan's 10 ms CPU limit.

## Deploy

```sh
cd infra/n4-meet
pnpm dlx wrangler login
pnpm dlx wrangler deploy
```

Put the printed `https://n4-meet.<you>.workers.dev` URL in `meetUrl` in
`packages/n4-build/src/brand.ts` before you build. Servers can override it with `N4_MEET_URL`.
