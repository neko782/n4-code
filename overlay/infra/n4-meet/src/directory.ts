import type { MeetAnnounce } from "@t3tools/n4-gateway/meet";

export interface MeetRow {
  readonly seq: number;
  readonly expiresAt: number;
  readonly blob: Uint8Array;
}

export interface MeetRows {
  readonly get: (id: string) => MeetRow | undefined;
  readonly set: (id: string, row: MeetRow) => void;
}

const TOMBSTONE_MS = 31 * 24 * 60 * 60 * 1000;

/**
 * Stores a verified announce unless an equal or newer one is live. A withdrawal keeps a
 * tombstone with its `seq`, so a replayed older announce cannot bring the record back.
 */
export function applyAnnounce(
  rows: MeetRows,
  id: string,
  announce: MeetAnnounce,
  now: number,
): "stored" | "stale" {
  const current = rows.get(id);
  if (current !== undefined && current.expiresAt > now && announce.seq <= current.seq) {
    return "stale";
  }
  rows.set(id, {
    seq: announce.seq,
    expiresAt: now + (announce.ttlSeconds === 0 ? TOMBSTONE_MS : announce.ttlSeconds * 1000),
    blob: announce.blob,
  });
  return "stored";
}

/** The live record under `id`; tombstones and expired rows read as missing. */
export function liveRecord(rows: MeetRows, id: string, now: number): MeetRow | undefined {
  const row = rows.get(id);
  return row === undefined || row.expiresAt <= now || row.blob.length === 0 ? undefined : row;
}
