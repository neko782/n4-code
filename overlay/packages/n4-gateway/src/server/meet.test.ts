// @effect-diagnostics nodeBuiltinImport:off - Announces to a stand-in directory over a real socket.
import * as NodeHttp from "node:http";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  encodeMeetConflict,
  encodeMeetRecord,
  MEET_MAX_SEQ_SKEW_MS,
  meetId,
  verifyMeetAnnounce,
} from "../meet.ts";
import { N4Secrets } from "./devices.ts";
import { layerMeet, meetResync, N4Meet, nextMeetSeq } from "./meet.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const EPOCH = Date.UTC(2026, 11, 1);

/**
 * Keeps only strictly newer writes per id that aren't too far ahead of its clock, like the
 * Worker, and records every answer. A `legacy` directory answers 409 without the held seq, like
 * the Worker before it said. Its clock is `clock.now`, which tests move with the TestClock.
 */
async function startDirectory(options: { readonly legacy?: boolean } = {}) {
  const latest = new Map<string, number>();
  const answers: Array<{ seq: number; status: number }> = [];
  const clock = { now: EPOCH };
  const waiters: Array<() => void> = [];
  const server = NodeHttp.createServer((request, response) => {
    const id = /^\/v1\/([0-9a-f]{32})$/.exec(request.url ?? "")?.[1] ?? "";
    if (request.method === "GET") {
      const seq = latest.get(id);
      if (seq === undefined) return void response.writeHead(404).end();
      return void response.writeHead(200).end(encodeMeetRecord(seq, new Uint8Array(40)));
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const announce = verifyMeetAnnounce(id, new Uint8Array(Buffer.concat(chunks)));
      if (!announce) return void response.writeHead(403).end();
      const held = latest.get(id) ?? 0;
      const status =
        announce.seq > held && announce.seq <= clock.now + MEET_MAX_SEQ_SKEW_MS ? 204 : 409;
      if (status === 204) latest.set(id, announce.seq);
      answers.push({ seq: announce.seq, status });
      response
        .writeHead(status)
        .end(status === 409 && !options.legacy ? encodeMeetConflict(held) : undefined);
      for (const wake of waiters.splice(0)) wake();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };
  const answered = (count: number): Promise<void> =>
    answers.length >= count
      ? Promise.resolve()
      : new Promise((resolve) => waiters.push(() => void answered(count).then(resolve)));
  return { url: `http://127.0.0.1:${port}`, answers, latest, clock, answered };
}

type Directory = Awaited<ReturnType<typeof startDirectory>>;

const startAt = (options?: { readonly legacy?: boolean }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(EPOCH);
    return yield* Effect.promise(() => startDirectory(options));
  });

/** Moves the server's clock and the directory's together. */
const advance = (directory: Directory, ms: number) =>
  Effect.gen(function* () {
    directory.clock.now += ms;
    yield* TestClock.adjust(Duration.millis(ms));
  });

const memorySecrets = (store: Map<string, Uint8Array>) =>
  Layer.succeed(
    N4Secrets,
    N4Secrets.of({
      get: (name) => Effect.succeed(Option.fromNullishOr(store.get(name))),
      set: (name, value) => Effect.sync(() => void store.set(name, value)),
      getOrCreateRandom: () => Effect.die("unused"),
    }),
  );

const subject = { kind: "directory", secret: new Uint8Array(32).fill(7) } as const;

const withMeet = <A>(
  url: string,
  store: Map<string, Uint8Array>,
  body: Effect.Effect<A, never, N4Meet>,
) =>
  body.pipe(
    Effect.provide(
      layerMeet.pipe(
        Layer.provide(memorySecrets(store)),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { N4_MEET_URL: url } }))),
      ),
    ),
  );

const announce = (urls: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const meet = yield* N4Meet;
    return yield* meet.announce(subject, urls, Duration.days(30));
  });

const announceTwice = (url: string, store: Map<string, Uint8Array>) =>
  withMeet(
    url,
    store,
    Effect.all([announce(["https://a.example"]), announce(["https://b.example"])]),
  );

describe("n4-meet sequence numbers", () => {
  it("advance past the clock and the last write", () => {
    expect(nextMeetSeq(0, 1_000)).toBe(1_000);
    expect(nextMeetSeq(1_000, 1_000)).toBe(1_001);
    expect(nextMeetSeq(5_000, 1_000)).toBe(5_001);
  });

  it("resync past a held seq only while the directory's clock bound allows it", () => {
    const now = 1_000_000;
    expect(meetResync(undefined, now)).toEqual({ retry: "no" });
    expect(meetResync(0, now)).toEqual({ retry: "now", seq: now });
    expect(meetResync(now + 5, now)).toEqual({ retry: "now", seq: now + 6 });
    expect(meetResync(now + MEET_MAX_SEQ_SKEW_MS - 1, now)).toEqual({
      retry: "now",
      seq: now + MEET_MAX_SEQ_SKEW_MS,
    });
    expect(meetResync(now + MEET_MAX_SEQ_SKEW_MS, now)).toEqual({ retry: "later", afterMs: 1001 });
    expect(meetResync(Number.MAX_SAFE_INTEGER - 1, now)).toEqual({ retry: "no" });
  });

  it.effect("keep being accepted after the clock goes back, across restarts", () =>
    Effect.gen(function* () {
      const directory = yield* startAt();
      const store = new Map<string, Uint8Array>();

      expect(yield* announceTwice(directory.url, store)).toEqual([true, true]);
      // A previous run whose clock read 2100 left its counter behind. The directory refuses a
      // seq that far ahead and says what it holds, so the server resyncs to it.
      const ahead = Date.UTC(2100, 0, 1);
      const bytes = new Uint8Array(8);
      new DataView(bytes.buffer).setBigUint64(0, BigInt(ahead));
      store.set("n4-meet-seq", bytes);
      expect(yield* announceTwice(directory.url, store)).toEqual([true, true]);
      // And a restart picks up where it left off.
      expect(yield* announceTwice(directory.url, store)).toEqual([true, true]);

      expect(directory.answers).toEqual([
        { seq: EPOCH, status: 204 },
        { seq: EPOCH + 1, status: 204 },
        { seq: ahead + 1, status: 409 },
        { seq: EPOCH + 2, status: 204 },
        { seq: EPOCH + 3, status: 204 },
        { seq: EPOCH + 4, status: 204 },
        { seq: EPOCH + 5, status: 204 },
      ]);
    }),
  );
});

describe("n4-meet refused writes", () => {
  it.effect("resync past a record another key holder wrote slightly ahead", () =>
    Effect.gen(function* () {
      const directory = yield* startAt();
      const pinned = EPOCH + 60_000;
      directory.latest.set(meetId(subject), pinned);

      expect(yield* announceTwice(directory.url, new Map())).toEqual([true, true]);
      expect(directory.answers).toEqual([
        { seq: EPOCH, status: 409 },
        { seq: pinned + 1, status: 204 },
        { seq: pinned + 2, status: 204 },
      ]);
    }),
  );

  it.effect("report failure for a seq no write can beat, without retrying", () =>
    Effect.gen(function* () {
      const directory = yield* startAt();
      directory.latest.set(meetId(subject), Number.MAX_SAFE_INTEGER);

      expect(yield* announceTwice(directory.url, new Map())).toEqual([false, false]);
      expect(directory.answers.map((answer) => answer.status)).toEqual([409, 409]);
    }),
  );

  it.effect("read the held seq from a lookup when the 409 doesn't carry it", () =>
    Effect.gen(function* () {
      const directory = yield* startAt({ legacy: true });
      const pinned = EPOCH + 60_000;
      directory.latest.set(meetId(subject), pinned);

      expect(yield* announceTwice(directory.url, new Map())).toEqual([true, true]);
      expect(directory.answers).toEqual([
        { seq: EPOCH, status: 409 },
        { seq: pinned + 1, status: 204 },
        { seq: pinned + 2, status: 204 },
      ]);
    }),
  );

  it.effect("retry once the directory's clock allows a seq past one pinned at its bound", () =>
    Effect.gen(function* () {
      const directory = yield* startAt();
      const pinned = EPOCH + MEET_MAX_SEQ_SKEW_MS + 300;
      directory.latest.set(meetId(subject), pinned);
      const stored = yield* withMeet(
        directory.url,
        new Map(),
        Effect.gen(function* () {
          const first = yield* announce(["https://a.example"]);
          yield* advance(directory, 1_000);
          expect(directory.answers).toHaveLength(1);
          yield* advance(directory, 301);
          yield* Effect.promise(() => directory.answered(2));
          return first;
        }),
      );

      expect(stored).toBe(false);
      expect(directory.answers).toEqual([
        { seq: EPOCH, status: 409 },
        { seq: pinned + 1, status: 204 },
      ]);
    }),
  );

  it.effect("drop a deferred retry when a newer announce for the record comes first", () =>
    Effect.gen(function* () {
      const directory = yield* startAt();
      const id = meetId(subject);
      directory.latest.set(id, EPOCH + MEET_MAX_SEQ_SKEW_MS + 300);
      yield* withMeet(
        directory.url,
        new Map(),
        Effect.gen(function* () {
          expect(yield* announce(["https://a.example"])).toBe(false);
          // The pin is gone (it expired, say), and a newer announce goes through first.
          directory.latest.delete(id);
          expect(yield* announce(["https://b.example"])).toBe(true);
          yield* advance(directory, 2_000);
          // A later write lands after anything the dropped retry would have sent.
          expect(yield* announce(["https://c.example"])).toBe(true);
        }),
      );

      expect(directory.answers.map((answer) => answer.status)).toEqual([409, 204, 204]);
    }),
  );
});
