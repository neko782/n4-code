// @effect-diagnostics globalDate:off - A plain Cloudflare Worker, outside any Effect runtime.
import { DurableObject } from "cloudflare:workers";
import {
  encodeMeetRecord,
  MEET_MAX_BLOB,
  verifyMeetAnnounce,
  warmMeetVerifier,
} from "@t3tools/n4-gateway/meet";

import { applyAnnounce, liveRecord, type MeetRows } from "./directory.ts";

interface Env {
  readonly DIRECTORY: DurableObjectNamespace<MeetDirectory>;
}

// A cold isolate's first Ed448 verify costs ~40 ms of JIT warm-up, over the free plan's 10 ms
// per request. Startup has its own budget, so pay it here; a warm verify is ~5 ms.
warmMeetVerifier();

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const MAX_BODY = 57 + 114 + 8 + 4 + MEET_MAX_BLOB;
const ROUTE = /^\/v1\/([0-9a-f]{32})$/;

type Row = { seq: number; expires_at: number; blob: ArrayBuffer };

export class MeetDirectory extends DurableObject<Env> {
  private readonly rows: MeetRows;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, expires_at INTEGER NOT NULL, blob BLOB NOT NULL)",
    );
    this.rows = {
      get: (id) => {
        const row = sql
          .exec<Row>("SELECT seq, expires_at, blob FROM records WHERE id = ?", id)
          .toArray()[0];
        return row && { seq: row.seq, expiresAt: row.expires_at, blob: new Uint8Array(row.blob) };
      },
      set: (id, row) => {
        sql.exec(
          "INSERT OR REPLACE INTO records (id, seq, expires_at, blob) VALUES (?, ?, ?, ?)",
          id,
          row.seq,
          row.expiresAt,
          row.blob,
        );
      },
    };
  }

  lookup(id: string): Uint8Array | null {
    const row = liveRecord(this.rows, id, Date.now());
    return row ? encodeMeetRecord(row.seq, row.blob) : null;
  }

  async announce(id: string, seq: number, ttlSeconds: number, blob: Uint8Array) {
    const result = applyAnnounce(this.rows, id, { seq, ttlSeconds, blob }, Date.now());
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
    }
    return result;
  }

  override async alarm() {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM records WHERE expires_at <= ?", Date.now());
    const left = sql.exec<{ n: number }>("SELECT count(*) AS n FROM records").one().n;
    if (left > 0) await this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const id = ROUTE.exec(new URL(request.url).pathname)?.[1];
    if (id === undefined) return new Response("Not found", { status: 404 });
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("v1"));

    if (request.method === "GET") {
      const record = await directory.lookup(id);
      return record
        ? new Response(new Uint8Array(record), {
            headers: { "content-type": "application/octet-stream", "cache-control": "no-store" },
          })
        : new Response("Not found", { status: 404 });
    }

    if (request.method === "PUT") {
      const length = Number(request.headers.get("content-length") ?? Number.NaN);
      if (!(length <= MAX_BODY)) return new Response("Too large", { status: 413 });
      const body = new Uint8Array(await request.arrayBuffer());
      if (body.length > MAX_BODY) return new Response("Too large", { status: 413 });
      const announce = verifyMeetAnnounce(id, body);
      if (announce === undefined) return new Response("Bad signature", { status: 403 });
      const result = await directory.announce(id, announce.seq, announce.ttlSeconds, announce.blob);
      return new Response(null, { status: result === "stored" ? 204 : 409 });
    }

    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, PUT" } });
  },
} satisfies ExportedHandler<Env>;
