import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { N4_BRAND } from "@t3tools/n4-build";

import type { DiscoverySecret } from "../discovery.ts";
import { meetAnnounce } from "../meet.ts";
import { N4Secrets } from "./devices.ts";

const SEQ_SECRET = "n4-meet-seq";

/**
 * The directory keeps only strictly newer writes, so `seq` never goes back: it is the clock when
 * that is ahead, else one past the last write. A clock that jumps back keeps advancing instead of
 * stalling until the old record expires.
 */
export const nextMeetSeq = (last: number, now: number): number => Math.max(last + 1, now);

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
    const takeSeq = seqLock.withPermits(1)(
      Effect.gen(function* () {
        const last = Option.match(yield* secrets.get(SEQ_SECRET), {
          onNone: () => 0,
          onSome: decodeSeq,
        });
        const seq = nextMeetSeq(last, yield* Clock.currentTimeMillis);
        yield* secrets.set(SEQ_SECRET, encodeSeq(seq));
        return seq;
      }),
    );
    return N4Meet.of({
      enabled: true,
      announce: Effect.fn("N4Meet.announce")(function* (subject, urls, ttl) {
        const seq = yield* takeSeq.pipe(
          Effect.catch((error) =>
            Effect.logWarning("N4 directory sequence unavailable", { cause: error }).pipe(
              Effect.as(undefined),
            ),
          ),
        );
        if (seq === undefined) return false;
        return yield* Effect.tryPromise({
          try: () =>
            meetAnnounce(meetUrl, {
              subject,
              urls,
              seq,
              ttlSeconds: Math.ceil(Duration.toSeconds(ttl)),
            }),
          catch: (cause) => new N4MeetError({ cause }),
        }).pipe(
          Effect.tap(() => Effect.logDebug("N4 directory updated", { kind: subject.kind })),
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning("N4 directory update failed", {
              kind: subject.kind,
              cause: error,
            }).pipe(Effect.as(false)),
          ),
        );
      }),
    });
  }),
);
