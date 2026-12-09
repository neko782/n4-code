import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { N4_BRAND } from "@t3tools/n4-build";

import type { DiscoverySecret } from "../discovery.ts";
import { meetAnnounce } from "../meet.ts";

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
    /** Withdraws the record when `urls` is empty. Failures are logged, never raised. */
    readonly announce: (
      subject: DiscoverySecret,
      urls: ReadonlyArray<string>,
      ttl: Duration.Duration,
    ) => Effect.Effect<void>;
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
        announce: Effect.fn("N4Meet.announce")(() => Effect.void),
      });
    }
    // The directory keeps only strictly newer writes, so two in one millisecond still advance.
    const lastSeq = yield* Ref.make(0);
    return N4Meet.of({
      enabled: true,
      announce: Effect.fn("N4Meet.announce")(function* (subject, urls, ttl) {
        const now = yield* Clock.currentTimeMillis;
        const seq = yield* Ref.updateAndGet(lastSeq, (last) => Math.max(last + 1, now));
        yield* Effect.tryPromise({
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
          Effect.catch((error) =>
            Effect.logWarning("N4 directory update failed", { kind: subject.kind, cause: error }),
          ),
        );
      }),
    });
  }),
);
