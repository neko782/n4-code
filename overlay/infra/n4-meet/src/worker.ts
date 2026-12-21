// @effect-diagnostics globalDate:off - A plain Cloudflare Worker, outside any Effect runtime.
import { DurableObject } from "cloudflare:workers";
import {
  encodeMeetConflict,
  encodeMeetRecord,
  MEET_MAX_BODY,
  verifyMeetAnnounce,
} from "@t3tools/n4-gateway/meet";

import {
  type AnnounceResult,
  applyAnnounce,
  liveRecord,
  type MeetRows,
  takeWrite,
  WRITE_WINDOW_MS,
  type WriteWindows,
  writerKey,
} from "./directory.ts";

interface Env {
  readonly DIRECTORY: DurableObjectNamespace<MeetDirectory>;
}

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** Records are sealed and named by a hash of their secret, so any page may look one up. */
const LOOKUP_HEADERS = { "access-control-allow-origin": "*", "cache-control": "no-store" };
const ROUTE = /^\/v1\/([0-9a-f]{32})$/;

type Row = { seq: number; expires_at: number; blob: ArrayBuffer };
type Window = { start: number; count: number };

export class MeetDirectory extends DurableObject<Env> {
  private readonly rows: MeetRows;
  private readonly windows: WriteWindows;
  /** Cached row count, so a write doesn't scan the table; the sweep recounts. */
  private rowCount: number | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, expires_at INTEGER NOT NULL, blob BLOB NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS writers (key TEXT PRIMARY KEY, start INTEGER NOT NULL, count INTEGER NOT NULL)",
    );
    this.rows = {
      get: (id) => {
        const row = sql
          .exec<Row>("SELECT seq, expires_at, blob FROM records WHERE id = ?", id)
          .toArray()[0];
        return row && { seq: row.seq, expiresAt: row.expires_at, blob: new Uint8Array(row.blob) };
      },
      set: (id, row) => {
        const added = sql.exec("SELECT 1 FROM records WHERE id = ?", id).toArray().length === 0;
        sql.exec(
          "INSERT OR REPLACE INTO records (id, seq, expires_at, blob) VALUES (?, ?, ?, ?)",
          id,
          row.seq,
          row.expiresAt,
          row.blob,
        );
        if (added && this.rowCount !== undefined) this.rowCount += 1;
      },
      size: () =>
        (this.rowCount ??= sql.exec<{ n: number }>("SELECT count(*) AS n FROM records").one().n),
    };
    this.windows = {
      get: (key) =>
        sql.exec<Window>("SELECT start, count FROM writers WHERE key = ?", key).toArray()[0],
      set: (key, window) => {
        sql.exec(
          "INSERT OR REPLACE INTO writers (key, start, count) VALUES (?, ?, ?)",
          key,
          window.start,
          window.count,
        );
      },
    };
  }

  lookup(id: string): Uint8Array | null {
    const row = liveRecord(this.rows, id, Date.now());
    return row ? encodeMeetRecord(row.seq, row.blob) : null;
  }

  async announce(
    writer: string,
    id: string,
    seq: number,
    ttlSeconds: number,
    blob: Uint8Array,
  ): Promise<AnnounceResult | { readonly status: "limited" }> {
    const now = Date.now();
    const result = takeWrite(this.windows, writer, now)
      ? applyAnnounce(this.rows, id, { seq, ttlSeconds, blob }, now)
      : ({ status: "limited" } as const);
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
    }
    return result;
  }

  override async alarm() {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM records WHERE expires_at <= ?", now);
    sql.exec("DELETE FROM writers WHERE start + ? <= ?", WRITE_WINDOW_MS, now);
    this.rowCount = sql.exec<{ n: number }>("SELECT count(*) AS n FROM records").one().n;
    const writers = sql.exec<{ n: number }>("SELECT count(*) AS n FROM writers").one().n;
    if (this.rowCount > 0 || writers > 0)
      await this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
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
            headers: { ...LOOKUP_HEADERS, "content-type": "application/octet-stream" },
          })
        : new Response("Not found", { status: 404, headers: LOOKUP_HEADERS });
    }

    if (request.method === "PUT") {
      const length = Number(request.headers.get("content-length") ?? Number.NaN);
      if (!(length <= MEET_MAX_BODY)) return new Response("Too large", { status: 413 });
      const body = new Uint8Array(await request.arrayBuffer());
      if (body.length > MEET_MAX_BODY) return new Response("Too large", { status: 413 });
      const announce = verifyMeetAnnounce(id, body);
      if (announce === undefined) return new Response("Bad token", { status: 403 });
      const result = await directory.announce(
        writerKey(request.headers.get("cf-connecting-ip")),
        id,
        announce.seq,
        announce.ttlSeconds,
        announce.blob,
      );
      switch (result.status) {
        case "stored":
          return new Response(null, { status: 204 });
        case "conflict":
          return new Response(new Uint8Array(encodeMeetConflict(result.currentSeq)), {
            status: 409,
            headers: { "content-type": "application/octet-stream" },
          });
        case "limited":
          return new Response("Too many writes", {
            status: 429,
            headers: { "retry-after": String(WRITE_WINDOW_MS / 1000) },
          });
        case "full":
          return new Response("Directory full", { status: 507 });
      }
    }

    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, PUT" } });
  },
} satisfies ExportedHandler<Env>;
