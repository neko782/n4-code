import {
  type MeetAnnounce,
  MEET_MAX_SEQ_SKEW_MS,
  MEET_MAX_TTL_SECONDS,
} from "@t3tools/n4-gateway/meet";

export interface MeetRow {
  readonly seq: number;
  readonly expiresAt: number;
  readonly blob: Uint8Array;
}

export interface MeetRows {
  readonly get: (id: string) => MeetRow | undefined;
  readonly set: (id: string, row: MeetRow) => void;
  /** Rows stored, expired ones included until the sweep removes them. */
  readonly size: () => number;
}

const TOMBSTONE_MS = MEET_MAX_TTL_SECONDS * 1000;

/**
 * Most records the directory holds. A server keeps one record plus one per pending pairing code,
 * so this is room for tens of thousands of servers while keeping storage far under the free plan's.
 */
export const MEET_MAX_ROWS = 50_000;

export type AnnounceResult =
  | { readonly status: "stored" }
  /** Refused: `seq` is not newer than the live one, or too far ahead of our clock. */
  | { readonly status: "conflict"; readonly currentSeq: number }
  /** Refused: a new id while the directory is full. */
  | { readonly status: "full" };

/**
 * Stores a verified announce unless an equal or newer one is live. A withdrawal keeps a
 * tombstone with its `seq`, so a replayed older announce cannot bring the record back. A `seq`
 * more than `MEET_MAX_SEQ_SKEW_MS` ahead of `now` is refused, so a holder of the secret can
 * block the record's other writers for at most that long.
 */
export function applyAnnounce(
  rows: MeetRows,
  id: string,
  announce: MeetAnnounce,
  now: number,
): AnnounceResult {
  const current = rows.get(id);
  const live = current !== undefined && current.expiresAt > now ? current : undefined;
  if (
    (live !== undefined && announce.seq <= live.seq) ||
    announce.seq > now + MEET_MAX_SEQ_SKEW_MS
  ) {
    return { status: "conflict", currentSeq: live?.seq ?? 0 };
  }
  if (current === undefined && rows.size() >= MEET_MAX_ROWS) return { status: "full" };
  const ttlSeconds = Math.min(announce.ttlSeconds, MEET_MAX_TTL_SECONDS);
  rows.set(id, {
    seq: announce.seq,
    expiresAt: now + (ttlSeconds === 0 ? TOMBSTONE_MS : ttlSeconds * 1000),
    blob: announce.blob,
  });
  return { status: "stored" };
}

/** The live record under `id`; tombstones and expired rows read as missing. */
export function liveRecord(rows: MeetRows, id: string, now: number): MeetRow | undefined {
  const row = rows.get(id);
  return row === undefined || row.expiresAt <= now || row.blob.length === 0 ? undefined : row;
}

export interface WriteWindow {
  readonly start: number;
  readonly count: number;
}

export interface WriteWindows {
  readonly get: (key: string) => WriteWindow | undefined;
  readonly set: (key: string, window: WriteWindow) => void;
}

export const WRITE_WINDOW_MS = 60 * 60 * 1000;
/**
 * Writes one address may make per window. A server writes its record about weekly and one per
 * pairing code (plus a withdrawal or a resync now and then), so this is far above normal use.
 */
export const MAX_WRITES_PER_WINDOW = 30;

/** Counts a write from `key` in a fixed window; false once the window's allowance is spent. */
export function takeWrite(windows: WriteWindows, key: string, now: number): boolean {
  const current = windows.get(key);
  const window =
    current === undefined || current.start + WRITE_WINDOW_MS <= now
      ? { start: now, count: 0 }
      : current;
  if (window.count >= MAX_WRITES_PER_WINDOW) return false;
  windows.set(key, { start: window.start, count: window.count + 1 });
  return true;
}

/**
 * The rate-limit key for a client address: IPv4 as is, IPv6 by its /64, since one host usually
 * holds a whole /64.
 */
export function writerKey(ip: string | null): string {
  if (ip === null || ip === "") return "unknown";
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"),
          ...right,
        ];
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}
