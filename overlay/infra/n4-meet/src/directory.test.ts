import {
  encodeMeetAnnounce,
  encodeMeetRecord,
  meetId,
  openMeetRecord,
  verifyMeetAnnounce,
} from "@t3tools/n4-gateway/meet";
import { describe, expect, it } from "vite-plus/test";

import { applyAnnounce, liveRecord, type MeetRow } from "./directory.ts";

const subject = { kind: "directory", secret: new Uint8Array(32).fill(3) } as const;
const stranger = { kind: "directory", secret: new Uint8Array(32).fill(4) } as const;

function memoryRows() {
  const rows = new Map<string, MeetRow>();
  return {
    get: (id: string) => rows.get(id),
    set: (id: string, row: MeetRow) => rows.set(id, row),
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
    expect(applyAnnounce(rows, id, verified, 0)).toBe("stored");
    const row = liveRecord(rows, id, 1000)!;
    expect(openMeetRecord(subject, encodeMeetRecord(row.seq, row.blob))).toEqual([
      "wss://a.example",
    ]);
    expect(openMeetRecord(stranger, encodeMeetRecord(row.seq, row.blob))).toEqual([]);
  });

  it("rejects writes signed by anyone else or altered on the way", () => {
    const { id, body } = announce(1, ["wss://a.example"]);
    const forged = encodeMeetAnnounce({
      subject: stranger,
      urls: ["wss://evil"],
      seq: 2,
      ttlSeconds: 60,
    });
    expect(verifyMeetAnnounce(id, forged.body)).toBeUndefined();
    const tampered = body.slice();
    tampered[tampered.length - 1]! ^= 1;
    expect(verifyMeetAnnounce(id, tampered)).toBeUndefined();
  });

  it("keeps the newest write and a withdrawal blocks replays until it expires", () => {
    const rows = memoryRows();
    const first = announce(1, ["wss://a.example"]);
    const second = announce(2, ["wss://b.example"]);
    expect(applyAnnounce(rows, second.id, second.verified, 0)).toBe("stored");
    expect(applyAnnounce(rows, first.id, first.verified, 0)).toBe("stale");

    const withdrawn = announce(3, [], 0);
    expect(applyAnnounce(rows, withdrawn.id, withdrawn.verified, 0)).toBe("stored");
    expect(liveRecord(rows, withdrawn.id, 1)).toBeUndefined();
    expect(applyAnnounce(rows, second.id, second.verified, 1)).toBe("stale");
  });

  it("forgets a record once its ttl passes", () => {
    const rows = memoryRows();
    const { id, verified } = announce(1, ["wss://a.example"], 60);
    applyAnnounce(rows, id, verified, 0);
    expect(liveRecord(rows, id, 59_999)).toBeDefined();
    expect(liveRecord(rows, id, 60_000)).toBeUndefined();
  });
});
