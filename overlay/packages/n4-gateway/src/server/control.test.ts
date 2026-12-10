import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import { decodePairingCode } from "../pairing.ts";
import { layerControl, N4Control, N4UpstreamAuth, PAIRING_READY_WAIT } from "./control.ts";
import { layerDevices, N4Secrets } from "./devices.ts";
import { N4Meet } from "./meet.ts";

interface Announced {
  readonly kind: string;
  readonly secret: Uint8Array;
  readonly urls: ReadonlyArray<string>;
}

/** N4Control over in-memory secrets, a stand-in upstream, and a directory the test answers for. */
const harness = (options: { readonly meetEnabled: boolean }) =>
  Effect.gen(function* () {
    const announced: Announced[] = [];
    const meetAnswer = yield* Deferred.make<boolean>();
    const store = new Map<string, Uint8Array>();
    const secrets = Layer.succeed(
      N4Secrets,
      N4Secrets.of({
        get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
        set: (name, value) => Effect.sync(() => void store.set(name, value)),
        getOrCreateRandom: (name, bytes) =>
          Effect.sync(() => {
            const existing = store.get(name);
            if (existing) return existing;
            const created = crypto.getRandomValues(new Uint8Array(bytes));
            store.set(name, created);
            return created;
          }),
      }),
    );
    const meet = Layer.succeed(
      N4Meet,
      N4Meet.of({
        enabled: options.meetEnabled,
        announce: (subject, urls) =>
          subject.kind === "pairing"
            ? Effect.sync(() => announced.push({ ...subject, urls })).pipe(
                Effect.andThen(Deferred.await(meetAnswer)),
              )
            : Effect.succeed(true),
      }),
    );
    const upstream = Layer.succeed(
      N4UpstreamAuth,
      N4UpstreamAuth.of({
        serverName: Effect.succeed("Test server"),
        issueCredential: () => Effect.succeed("credential"),
        revokeSessions: () => Effect.succeed(0),
      }),
    );
    const context = yield* Layer.build(
      layerControl.pipe(
        Layer.provideMerge(layerDevices),
        Layer.provideMerge(Layer.mergeAll(meet, upstream)),
        Layer.provideMerge(secrets),
      ),
    );
    return { control: Context.get(context, N4Control), announced, meetAnswer };
  });

describe("N4Control pairing codes", () => {
  it.effect("hands out a code only once the tunnel is up and n4-meet holds its record", () =>
    Effect.gen(function* () {
      const { control, announced, meetAnswer } = yield* harness({ meetEnabled: true });
      yield* control.setPublicUrls([], true);
      const issuing = yield* Effect.forkChild(control.createPairingCode([]));
      yield* TestClock.adjust("5 seconds");
      expect(issuing.pollUnsafe()).toBeUndefined();
      expect(announced).toEqual([]);

      yield* control.setPublicUrls(["wss://tunnel.example"], false);
      yield* TestClock.adjust("1 second");
      expect(announced).toHaveLength(1);
      expect(announced[0]!.urls).toEqual(["wss://tunnel.example"]);
      expect(issuing.pollUnsafe()).toBeUndefined();

      yield* Deferred.succeed(meetAnswer, true);
      const issued = yield* Fiber.join(issuing);
      expect(issued.nearbyOnly).toBe(false);
      expect(decodePairingCode(issued.code)).toEqual(announced[0]!.secret);
    }),
  );

  it.effect("gives up after the wait and flags the code as reachable nearby only", () =>
    Effect.gen(function* () {
      const { control, announced } = yield* harness({ meetEnabled: true });
      yield* control.setPublicUrls([], true);
      const issuing = yield* Effect.forkChild(control.createPairingCode([]));
      yield* TestClock.adjust(PAIRING_READY_WAIT);
      const issued = yield* Fiber.join(issuing);
      expect(issued.nearbyOnly).toBe(true);
      expect(announced).toEqual([]);
    }),
  );

  it.effect("doesn't wait when n4-meet or the tunnel is off", () =>
    Effect.gen(function* () {
      const meetOff = yield* harness({ meetEnabled: false });
      yield* meetOff.control.setPublicUrls([], true);
      const withoutMeet = yield* meetOff.control.createPairingCode([]);
      expect(withoutMeet.nearbyOnly).toBe(true);
      expect(meetOff.announced).toEqual([]);

      const tunnelOff = yield* harness({ meetEnabled: true });
      yield* tunnelOff.control.setPublicUrls([], false);
      const withoutTunnel = yield* tunnelOff.control.createPairingCode([]);
      expect(withoutTunnel.nearbyOnly).toBe(true);
      expect(tunnelOff.announced).toEqual([]);
    }),
  );
});
