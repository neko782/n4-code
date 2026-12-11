import {
  encodeMeetAnnounce,
  encodeMeetRecord,
  MEET_MAX_SEQ_SKEW_MS,
  MEET_MAX_TTL_SECONDS,
  meetId,
  openMeetRecord,
  verifyMeetAnnounce,
} from "@t3tools/n4-gateway/meet";
import { describe, expect, it } from "vite-plus/test";

import {
  applyAnnounce,
  liveRecord,
  MAX_WRITES_PER_WINDOW,
  MEET_MAX_ROWS,
  type MeetRow,
  takeWrite,
  WRITE_WINDOW_MS,
  type WriteWindow,
  writerKey,
} from "./directory.ts";

const subject = { kind: "directory", secret: new Uint8Array(32).fill(3) } as const;
const stranger = { kind: "directory", secret: new Uint8Array(32).fill(4) } as const;

function memoryRows() {
  const rows = new Map<string, MeetRow>();
  return {
    get: (id: string) => rows.get(id),
    set: (id: string, row: MeetRow) => void rows.set(id, row),
    size: () => rows.size,
  };
}

const announce = (seq: number, urls: ReadonlyArray<string>, ttlSeconds = 60) => {
  const { id, body } = encodeMeetAnnounce({ subject, urls, seq, ttlSeconds });
  const verified = verifyMeetAnnounce(id, body);
  if (!verified) throw new Error("announce did not verify");
  return { id, verified, body };
};

describe("n4-meet directory", () => {
  it("serves only what the secret's holder sealed, and only to holders", () => {
    const rows = memoryRows();
    const { id, verified } = announce(1, ["wss://a.example"]);
    expect(id).toBe(meetId(subject));
    expect(applyAnnounce(rows, id, verified, 0)).toEqual({ status: "stored" });
    const row = liveRecord(rows, id, 1000)!;
    expect(openMeetRecord(subject, encodeMeetRecord(row.seq, row.blob))).toEqual([
      "wss://a.example",
    ]);
    expect(openMeetRecord(stranger, encodeMeetRecord(row.seq, row.blob))).toEqual([]);
  });

  it("accepts a write only with the token that hashes to the record id", () => {
    const { id, body } = announce(1, ["wss://a.example"]);
    const forged = encodeMeetAnnounce({
      subject: stranger,
      urls: ["wss://evil"],
      seq: 2,
      ttlSeconds: 60,
    });
    expect(verifyMeetAnnounce(id, forged.body)).toBeUndefined();
    const badToken = body.slice();
    badToken[0]! ^= 1;
    expect(verifyMeetAnnounce(id, badToken)).toBeUndefined();
    expect(verifyMeetAnnounce(id, body.subarray(0, 40))).toBeUndefined();
  });

  it("serves nothing for a blob that wasn't sealed under the secret", () => {
    const { id, body } = announce(1, ["wss://a.example"]);
    const tampered = body.slice();
    tampered[tampered.length - 1]! ^= 1;
    const verified = verifyMeetAnnounce(id, tampered)!;
    expect(openMeetRecord(subject, encodeMeetRecord(verified.seq, verified.blob))).toEqual([]);
  });

  it("keeps the newest write and a withdrawal blocks replays until it expires", () => {
    const rows = memoryRows();
    const first = announce(1, ["wss://a.example"]);
    const second = announce(2, ["wss://b.example"]);
    expect(applyAnnounce(rows, second.id, second.verified, 0)).toEqual({ status: "stored" });
    expect(applyAnnounce(rows, first.id, first.verified, 0)).toEqual({
      status: "conflict",
      currentSeq: 2,
    });

    const withdrawn = announce(3, [], 0);
    expect(applyAnnounce(rows, withdrawn.id, withdrawn.verified, 0)).toEqual({ status: "stored" });
    expect(liveRecord(rows, withdrawn.id, 1)).toBeUndefined();
    expect(applyAnnounce(rows, second.id, second.verified, 1)).toEqual({
      status: "conflict",
      currentSeq: 3,
    });
  });

  it("forgets a record once its ttl passes", () => {
    const rows = memoryRows();
    const { id, verified } = announce(1, ["wss://a.example"], 60);
    applyAnnounce(rows, id, verified, 0);
    expect(liveRecord(rows, id, 59_999)).toBeDefined();
    expect(liveRecord(rows, id, 60_000)).toBeUndefined();
  });

  it("refuses a seq too far ahead of its clock, so a pinned record lasts at most the skew", () => {
    const rows = memoryRows();
    const now = 1_000_000;
    const pinned = announce(Number.MAX_SAFE_INTEGER, ["wss://evil.example"]);
    expect(applyAnnounce(rows, pinned.id, pinned.verified, now)).toEqual({
      status: "conflict",
      currentSeq: 0,
    });
    expect(liveRecord(rows, pinned.id, now)).toBeUndefined();

    const edge = announce(now + MEET_MAX_SEQ_SKEW_MS, ["wss://evil.example"], 3600);
    expect(applyAnnounce(rows, edge.id, edge.verified, now)).toEqual({ status: "stored" });
    // The server's own write is refused, with the seq it has to beat, until the clock catches up.
    const own = announce(now + 1, ["wss://a.example"]);
    expect(applyAnnounce(rows, own.id, own.verified, now)).toEqual({
      status: "conflict",
      currentSeq: now + MEET_MAX_SEQ_SKEW_MS,
    });
    const later = now + 1 + 1000;
    const resynced = announce(now + MEET_MAX_SEQ_SKEW_MS + 1, ["wss://a.example"]);
    expect(applyAnnounce(rows, resynced.id, resynced.verified, later)).toEqual({
      status: "stored",
    });
  });

  it("caps the ttl, for withdrawals too", () => {
    const rows = memoryRows();
    const { body } = encodeMeetAnnounce({
      subject,
      urls: ["wss://a.example"],
      seq: 1,
      ttlSeconds: MEET_MAX_TTL_SECONDS + 1,
    });
    expect(verifyMeetAnnounce(meetId(subject), body)).toBeUndefined();

    const { id, verified } = announce(1, ["wss://a.example"]);
    applyAnnounce(rows, id, { ...verified, ttlSeconds: 2 ** 32 - 1 }, 0);
    expect(rows.get(id)!.expiresAt).toBe(MEET_MAX_TTL_SECONDS * 1000);
    const withdrawn = announce(2, [], 0);
    applyAnnounce(rows, id, withdrawn.verified, 0);
    expect(rows.get(id)!.expiresAt).toBe(MEET_MAX_TTL_SECONDS * 1000);
  });

  it("refuses new ids once full, but still updates existing ones", () => {
    const rows = memoryRows();
    const filler = { seq: 1, expiresAt: 10_000, blob: new Uint8Array(1) };
    for (let i = 0; i < MEET_MAX_ROWS; i++) rows.set(i.toString(16).padStart(32, "0"), filler);
    const { id, verified } = announce(5, ["wss://a.example"]);
    expect(applyAnnounce(rows, id, verified, 0)).toEqual({ status: "full" });
    const existing = (0).toString(16).padStart(32, "0");
    expect(applyAnnounce(rows, existing, verified, 0)).toEqual({ status: "stored" });
  });
});

describe("n4-meet write limits", () => {
  it("allows a fixed number of writes per address per window", () => {
    const store = new Map<string, WriteWindow>();
    const windows = {
      get: (key: string) => store.get(key),
      set: (key: string, w: WriteWindow) => void store.set(key, w),
    };
    for (let i = 0; i < MAX_WRITES_PER_WINDOW; i++) expect(takeWrite(windows, "a", i)).toBe(true);
    expect(takeWrite(windows, "a", 100)).toBe(false);
    expect(takeWrite(windows, "b", 100)).toBe(true);
    expect(takeWrite(windows, "a", WRITE_WINDOW_MS - 1)).toBe(false);
    expect(takeWrite(windows, "a", WRITE_WINDOW_MS)).toBe(true);
  });

  it("keys IPv4 by address and IPv6 by /64", () => {
    expect(writerKey("203.0.113.7")).toBe("203.0.113.7");
    expect(writerKey(null)).toBe("unknown");
    expect(writerKey("2001:db8:0:1::5")).toBe("2001:db8:0:1::/64");
    expect(writerKey("2001:DB8:0000:0001:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:0:1::/64");
    expect(writerKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(writerKey("::1")).toBe("0:0:0:0::/64");
  });
});
