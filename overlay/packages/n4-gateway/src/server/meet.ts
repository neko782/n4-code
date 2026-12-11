import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { N4_BRAND } from "@t3tools/n4-build";

import type { DiscoverySecret } from "../discovery.ts";
import { MEET_MAX_SEQ_SKEW_MS, meetAnnounce, meetId, type MeetAnnounceResult } from "../meet.ts";
import { N4Secrets } from "./devices.ts";

const SEQ_SECRET = "n4-meet-seq";

/**
 * The directory keeps only strictly newer writes, so `seq` never goes back: it is the clock when
 * that is ahead, else one past the last write. A clock that jumps back keeps advancing instead of
 * stalling until the old record expires.
 */
export const nextMeetSeq = (last: number, now: number): number => Math.max(last + 1, now);

/**
 * What to do after the directory refused `seq` and said it holds `currentSeq`. Its clock bounds
 * how far ahead a `seq` may be, so a held `seq` within that bound is retried past right away
 * ("now"), one a little beyond it once the clock catches up ("later"), and anything else (an old
 * directory's pinned record, or a clock far off) is given up on.
 */
export const meetResync = (
  currentSeq: number | undefined,
  now: number,
):
  | { readonly retry: "now"; readonly seq: number }
  | { readonly retry: "later"; readonly afterMs: number }
  | { readonly retry: "no" } => {
  if (currentSeq === undefined) return { retry: "no" };
  const seq = Math.max(currentSeq + 1, now);
  if (seq <= now + MEET_MAX_SEQ_SKEW_MS) return { retry: "now", seq };
  if (seq <= now + 2 * MEET_MAX_SEQ_SKEW_MS) {
    return { retry: "later", afterMs: seq - now - MEET_MAX_SEQ_SKEW_MS + 1000 };
  }
  return { retry: "no" };
};

const encodeSeq = (seq: number) => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(seq));
  return bytes;
};

const decodeSeq = (bytes: Uint8Array): number => {
  if (bytes.length !== 8) return 0;
  const seq = Number(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(0));
  return Number.isSafeInteger(seq) ? seq : 0;
};

export class N4MeetError extends Schema.TaggedError<N4MeetError>()("N4MeetError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The n4-meet directory did not accept the update.";
  }
}

/** Publishes where the gateway is to n4-meet; does nothing when no directory is configured. */
export class N4Meet extends Context.Service<
  N4Meet,
  {
    readonly enabled: boolean;
    /**
     * Withdraws the record when `urls` is empty. Failures are logged, never raised; the result
     * says whether the directory took the write.
     */
    readonly announce: (
      subject: DiscoverySecret,
      urls: ReadonlyArray<string>,
      ttl: Duration.Duration,
    ) => Effect.Effect<boolean>;
  }
>()("@t3tools/n4-gateway/server/meet/N4Meet") {}

export const layerMeet = Layer.effect(
  N4Meet,
  Effect.gen(function* () {
    const meetUrl = (yield* Config.String("N4_MEET_URL").pipe(
      Config.withDefault(N4_BRAND.meetUrl),
    )).trim();
    if (meetUrl === "") {
      return N4Meet.of({
        enabled: false,
        announce: Effect.fn("N4Meet.announce")(() => Effect.succeed(false)),
      });
    }
    const secrets = yield* N4Secrets;
    const seqLock = yield* Semaphore.make(1);
    // Persisted before the write goes out, so a restart never reuses a seq the directory has seen.
    // After a refusal it resyncs past the seq the directory holds instead, which may move the
    // counter back: one far ahead of the clock is refused by the directory anyway.
    const takeSeq = (heldSeq?: number) =>
      seqLock.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const last = Option.match(yield* secrets.get(SEQ_SECRET), {
            onNone: () => 0,
            onSome: decodeSeq,
          });
          const seq = heldSeq === undefined ? nextMeetSeq(last, now) : nextMeetSeq(heldSeq, now);
          yield* secrets.set(SEQ_SECRET, encodeSeq(seq));
          return seq;
        }),
      );
    // At most one deferred retry per record; a newer announce for it cancels the old one.
    const retries = yield* FiberMap.make<string>();

    const put = (
      subject: DiscoverySecret,
      urls: ReadonlyArray<string>,
      ttl: Duration.Duration,
      seq: number,
    ) =>
      Effect.tryPromise({
        try: (): Promise<MeetAnnounceResult> =>
          meetAnnounce(meetUrl, {
            subject,
            urls,
            seq,
            ttlSeconds: Math.ceil(Duration.toSeconds(ttl)),
          }),
        catch: (cause) => new N4MeetError({ cause }),
      });

    const write: (
      subject: DiscoverySecret,
      urls: ReadonlyArray<string>,
      ttl: Duration.Duration,
      options: { readonly heldSeq?: number; readonly mayDefer: boolean },
    ) => Effect.Effect<boolean> = Effect.fn("N4Meet.write")(
      function* (subject, urls, ttl, options) {
        const attempt = Effect.gen(function* () {
          const first = yield* put(subject, urls, ttl, yield* takeSeq(options.heldSeq));
          if (first.stored) return true;
          const resync = meetResync(first.currentSeq, yield* Clock.currentTimeMillis);
          yield* Effect.logWarning(
            "N4 directory refused the update: it holds a newer record (another holder of the key wrote it) or this server's sequence is ahead of its clock",
            { kind: subject.kind, currentSeq: first.currentSeq, retry: resync.retry },
          );
          if (resync.retry === "now" && first.currentSeq !== undefined) {
            const second = yield* put(subject, urls, ttl, yield* takeSeq(first.currentSeq));
            if (second.stored) return true;
            yield* Effect.logWarning("N4 directory refused the resynced update", {
              kind: subject.kind,
              currentSeq: second.currentSeq,
            });
          } else if (
            resync.retry === "later" &&
            first.currentSeq !== undefined &&
            options.mayDefer
          ) {
            const heldSeq = first.currentSeq;
            yield* FiberMap.run(
              retries,
              meetId(subject),
              write(subject, urls, ttl, { heldSeq, mayDefer: false }).pipe(
                Effect.delay(Duration.millis(resync.afterMs)),
              ),
            );
          }
          return false;
        });
        return yield* attempt.pipe(
          Effect.tap((stored) =>
            stored ? Effect.logDebug("N4 directory updated", { kind: subject.kind }) : Effect.void,
          ),
          Effect.catch((error) =>
            Effect.logWarning("N4 directory update failed", {
              kind: subject.kind,
              cause: error,
            }).pipe(Effect.as(false)),
          ),
        );
      },
    );

    return N4Meet.of({
      enabled: true,
      announce: Effect.fn("N4Meet.announce")(function* (subject, urls, ttl) {
        yield* FiberMap.remove(retries, meetId(subject));
        return yield* write(subject, urls, ttl, { mayDefer: true });
      }),
    });
  }),
);
