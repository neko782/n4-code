import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import { nodeTlsBackend } from "@t3tools/n4-tls/node";

import { acceptPairing, pairClient } from "../handshake.ts";
import type { CarrierSocket } from "../mux.ts";
import { pairDevice, PairingRefusedError } from "../pairDevice.ts";
import {
  decodePairingCode,
  pairingIdentity,
  pairingPsk,
  PAIRING_APPROVAL_TIMEOUT_MS,
} from "../pairing.ts";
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

type Listener = (event: { readonly data: unknown }) => void;

/** Two connected carrier ends in memory, delivering in order on later turns like a socket. */
function carrierPair(): readonly [CarrierSocket, CarrierSocket] {
  class End implements CarrierSocket {
    binaryType = "arraybuffer";
    readyState = 1;
    peer!: End;
    readonly listeners = { message: [] as Listener[], close: [] as Array<() => void> };
    send(data: Uint8Array) {
      const copy = data.slice();
      setImmediate(() => {
        for (const listener of this.peer.listeners.message) listener({ data: copy });
      });
    }
    close() {
      if (this.readyState !== 1) return;
      this.readyState = this.peer.readyState = 3;
      setImmediate(() => {
        for (const end of [this, this.peer]) for (const listener of end.listeners.close) listener();
      });
    }
    addEventListener(type: "message" | "close" | "error" | "open", listener: Listener) {
      if (type === "message") this.listeners.message.push(listener);
      if (type === "close") this.listeners.close.push(() => listener({ data: undefined }));
    }
  }
  const device = new End();
  const gateway = new End();
  device.peer = gateway;
  gateway.peer = device;
  return [device, gateway];
}

/** A device spending `code` against the server's pending pairing, over an in-memory carrier. */
const startPairing = (
  control: N4Control["Service"],
  issued: { readonly code: string; readonly codeId: string },
) =>
  Effect.gen(function* () {
    const pending = Option.getOrThrow(yield* control.pairingFor(issued.codeId));
    const [device, gateway] = carrierPair();
    void acceptPairing({
      socket: gateway,
      backend: nodeTlsBackend,
      identity: pending.identity,
      psk: pending.psk,
      handle: pending.handle,
    });
    let shown!: (code: string) => void;
    const deviceCode = new Promise<string>((resolve) => (shown = resolve));
    const result = pairDevice({
      gatewayUrl: "ws://gateway.test",
      code: issued.code,
      name: "Test phone",
      backend: nodeTlsBackend,
      createSocket: () => device,
      onConfirmationCode: shown,
    }).then(
      (response) => ({ response }),
      (error: unknown) => ({ error }),
    );
    return { device, deviceCode, result };
  });

/** The next waiting request, once one arrives. */
const nextRequest = (control: N4Control["Service"]) =>
  Effect.gen(function* () {
    let since: number | undefined;
    for (;;) {
      const current = yield* control.pairingRequests(since);
      if (current.requests.length > 0) return current.requests[0]!;
      since = current.version;
    }
  });

const refusalOf = (outcome: object) =>
  "error" in outcome && outcome.error instanceof PairingRefusedError
    ? outcome.error.reason
    : outcome;

describe("N4Control pairing confirmation", () => {
  it.effect("shows the same code on both ends and stores the device only once allowed", () =>
    Effect.gen(function* () {
      const { control } = yield* harness({ meetEnabled: false });
      const issued = yield* control.createPairingCode([]);
      const pairing = yield* startPairing(control, issued);
      const request = yield* nextRequest(control);
      expect(request).toMatchObject({ codeId: issued.codeId, deviceName: "Test phone" });
      expect(request.code).toMatch(/^\d{3} \d{3}$/);
      expect(request.code).toBe(yield* Effect.promise(() => pairing.deviceCode));
      expect((yield* control.snapshot).devices).toEqual([]);

      yield* control.answerPairingRequest(request.id, true);
      const outcome = yield* Effect.promise(() => pairing.result);
      expect("response" in outcome && outcome.response.deviceId).toMatch(/^[0-9a-f-]{36}$/);
      expect((yield* control.snapshot).devices).toEqual([
        expect.objectContaining({ name: "Test phone" }),
      ]);
      expect((yield* control.pairingRequests()).requests).toEqual([]);
    }),
  );

  it.effect("stores nothing when the owner denies, and the code stays spent", () =>
    Effect.gen(function* () {
      const { control } = yield* harness({ meetEnabled: false });
      const issued = yield* control.createPairingCode([]);
      const pairing = yield* startPairing(control, issued);
      const request = yield* nextRequest(control);
      yield* control.answerPairingRequest(request.id, false);
      expect(refusalOf(yield* Effect.promise(() => pairing.result))).toBe("declined");
      expect((yield* control.snapshot).devices).toEqual([]);
      expect(Option.isNone(yield* control.pairingFor(issued.codeId))).toBe(true);
    }),
  );

  it.effect("times out after a minute without an answer", () =>
    Effect.gen(function* () {
      const { control } = yield* harness({ meetEnabled: false });
      const issued = yield* control.createPairingCode([]);
      const pairing = yield* startPairing(control, issued);
      const request = yield* nextRequest(control);
      yield* TestClock.adjust(PAIRING_APPROVAL_TIMEOUT_MS - 1);
      expect((yield* control.pairingRequests()).requests).toHaveLength(1);
      yield* TestClock.adjust(1);
      expect(refusalOf(yield* Effect.promise(() => pairing.result))).toBe("timeout");
      expect((yield* control.pairingRequests()).requests).toEqual([]);
      expect((yield* control.snapshot).devices).toEqual([]);
      const late = yield* Effect.flip(control.answerPairingRequest(request.id, true));
      expect(late._tag).toBe("N4PairingRequestNotFoundError");
    }),
  );

  it.effect("drops the request when the device disconnects, storing nothing", () =>
    Effect.gen(function* () {
      const { control } = yield* harness({ meetEnabled: false });
      const issued = yield* control.createPairingCode([]);
      const pairing = yield* startPairing(control, issued);
      const request = yield* nextRequest(control);
      const { version } = yield* control.pairingRequests();
      pairing.device.close();
      expect((yield* control.pairingRequests(version)).requests).toEqual([]);
      const late = yield* Effect.flip(control.answerPairingRequest(request.id, true));
      expect(late._tag).toBe("N4PairingRequestNotFoundError");
      expect((yield* control.snapshot).devices).toEqual([]);
      expect(Option.isNone(yield* control.pairingFor(issued.codeId))).toBe(true);
    }),
  );

  it.effect(
    "shows different codes to the device and the owner when someone relays with the stolen code",
    () =>
      Effect.gen(function* () {
        const { control } = yield* harness({ meetEnabled: false });
        const issued = yield* control.createPairingCode([]);
        const secret = decodePairingCode(issued.code)!;
        const pending = Option.getOrThrow(yield* control.pairingFor(issued.codeId));
        const [device, relayFront] = carrierPair();
        const [relayBack, gateway] = carrierPair();
        void acceptPairing({
          socket: gateway,
          backend: nodeTlsBackend,
          identity: pending.identity,
          psk: pending.psk,
          handle: pending.handle,
        });
        // The relay knows the secret, so it completes both handshakes and passes the request on.
        void acceptPairing({
          socket: relayFront,
          backend: nodeTlsBackend,
          identity: pairingIdentity(secret),
          psk: pairingPsk(secret),
          handle: (request) =>
            pairClient({
              socket: relayBack,
              backend: nodeTlsBackend,
              identity: pairingIdentity(secret),
              psk: pairingPsk(secret),
              request,
            }),
        });
        let shown!: (code: string) => void;
        const deviceCode = new Promise<string>((resolve) => (shown = resolve));
        const result = pairDevice({
          gatewayUrl: "ws://gateway.test",
          code: issued.code,
          name: "Test phone",
          backend: nodeTlsBackend,
          createSocket: () => device,
          onConfirmationCode: shown,
        }).then(
          () => ({}),
          (error: unknown) => ({ error }),
        );

        const request = yield* nextRequest(control);
        expect(request.code).not.toBe(yield* Effect.promise(() => deviceCode));
        // The owner sees the mismatch and denies.
        yield* control.answerPairingRequest(request.id, false);
        expect(refusalOf(yield* Effect.promise(() => result))).toBe("declined");
        expect((yield* control.snapshot).devices).toEqual([]);
      }),
  );
});
