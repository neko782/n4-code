import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";
import { randomBytes } from "@noble/hashes/utils.js";

import { nodeTlsBackend } from "@t3tools/n4-tls/node";

import { acceptTls, connectTls } from "@t3tools/n4-tls";

import { acceptPairing, pairClient } from "../handshake.ts";
import type { CarrierSocket } from "../mux.ts";
import type { PendingPairing } from "../node/gateway.ts";
import { pairDevice, PairingRefusedError } from "../pairDevice.ts";
import {
  bytesToHex,
  decodeJson,
  decodePairingCode,
  encodeJson,
  encodePairingHello,
  encodePairingNonce,
  n4SessionLabel,
  PAIRING_EXPORTER_LABEL,
  pairingCommit,
  pairingConfirmationCode,
  pairingIdentity,
  pairingPsk,
  parseN4SessionLabel,
  parsePairingHello,
  parsePairingNonce,
  PAIRING_APPROVAL_TIMEOUT_MS,
  type PairingResponse,
} from "../pairing.ts";
import { encodeMessage, MessageReader } from "../protocol.ts";
import {
  layerControl,
  N4Control,
  N4UpstreamAuth,
  N4UpstreamAuthError,
  PAIRING_READY_WAIT,
  TUNNEL_READY_WINDOW,
} from "./control.ts";
import { layerDevices, N4Devices, N4Secrets, N4SecretsError } from "./devices.ts";
import { N4Meet } from "./meet.ts";
import {
  N4Cloudflared,
  N4TunnelConnected,
  N4TunnelOnline,
  N4TunnelProbe,
  runTunnel,
} from "./tunnel.ts";

interface Announced {
  readonly kind: string;
  readonly secret: Uint8Array;
  readonly urls: ReadonlyArray<string>;
}

/** What the stand-in upstream auth was asked, and how it answers. */
interface Upstream {
  /** Labels of issued credentials, by credential id. */
  readonly issued: Map<string, string>;
  readonly revokedCredentials: string[];
  /** Fingerprints whose sessions were revoked, in order, failed attempts included. */
  readonly revokedSessions: string[];
  /** Upstream session labels, by session id. */
  readonly sessions: Map<string, string>;
  /** Session revocations fail while this is set. */
  failRevoke: boolean;
  /** Runs while a credential is being issued. */
  onIssue: Effect.Effect<void>;
}

/** N4Control over in-memory secrets, a stand-in upstream, and a directory the test answers for. */
const harness = (options: {
  readonly meetEnabled: boolean;
  readonly store?: Map<string, Uint8Array>;
  readonly upstream?: Upstream;
}) =>
  Effect.gen(function* () {
    const announced: Announced[] = [];
    const directory = { stores: true, writes: [] as Array<ReadonlyArray<string>> };
    const meetAnswer = yield* Deferred.make<boolean>();
    const store = options.store ?? new Map<string, Uint8Array>();
    const auth: Upstream = options.upstream ?? {
      issued: new Map(),
      revokedCredentials: [],
      revokedSessions: [],
      sessions: new Map(),
      failRevoke: false,
      onIssue: Effect.void,
    };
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
            : Effect.sync(() => {
                directory.writes.push(urls);
                return directory.stores;
              }),
      }),
    );
    const upstream = Layer.succeed(
      N4UpstreamAuth,
      N4UpstreamAuth.of({
        serverName: Effect.succeed("Test server"),
        issueCredential: ({ label }) =>
          Effect.suspend(() => auth.onIssue).pipe(
            Effect.map(() => {
              const id = `link-${auth.issued.size + 1}`;
              auth.issued.set(id, label);
              return { id, credential: `credential-${id}` };
            }),
          ),
        revokeCredential: (id) => Effect.sync(() => void auth.revokedCredentials.push(id)),
        revokeSessions: (fingerprint) =>
          Effect.suspend(() => {
            auth.revokedSessions.push(fingerprint);
            return auth.failRevoke
              ? Effect.fail(new N4UpstreamAuthError({ operation: "revoke", cause: "db locked" }))
              : Effect.succeed(1);
          }),
        sessionLabel: (sessionId) =>
          Effect.sync(() => Option.fromNullishOr(auth.sessions.get(sessionId))),
      }),
    );
    const context = yield* Layer.build(
      layerControl.pipe(
        Layer.provideMerge(layerDevices),
        Layer.provideMerge(Layer.mergeAll(meet, upstream)),
        Layer.provideMerge(secrets),
      ),
    );
    return {
      control: Context.get(context, N4Control),
      devices: Context.get(context, N4Devices),
      announced,
      directory,
      meetAnswer,
      store,
      auth,
    };
  });

describe("N4Control pairing codes", () => {
  it.effect("hands out a code only once the tunnel is up and n4-meet holds its record", () =>
    Effect.gen(function* () {
      const { control, announced, meetAnswer } = yield* harness({ meetEnabled: true });
      yield* control.setPublicUrls([], "connecting");
      const issuing = yield* Effect.forkChild(control.createPairingCode([]));
      yield* TestClock.adjust("5 seconds");
      expect(issuing.pollUnsafe()).toBeUndefined();
      expect(announced).toEqual([]);

      yield* control.setPublicUrls(["wss://tunnel.example"], "ready");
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
      yield* control.setPublicUrls([], "connecting");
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
      yield* meetOff.control.setPublicUrls([], "connecting");
      const withoutMeet = yield* meetOff.control.createPairingCode([]);
      expect(withoutMeet.nearbyOnly).toBe(true);
      expect(meetOff.announced).toEqual([]);

      const tunnelOff = yield* harness({ meetEnabled: true });
      yield* tunnelOff.control.setPublicUrls([], "ready");
      const withoutTunnel = yield* tunnelOff.control.createPairingCode([]);
      expect(withoutTunnel.nearbyOnly).toBe(true);
      expect(tunnelOff.announced).toEqual([]);
    }),
  );
});

describe("N4Control directory record", () => {
  const LAN = "ws://192.168.1.20:4774";

  it.effect("names the local addresses after the tunnel, and alone while it is down", () =>
    Effect.gen(function* () {
      const { control, directory } = yield* harness({ meetEnabled: true });
      yield* control.setLocalUrls([LAN]);
      yield* control.setLocalUrls([LAN]);
      yield* TestClock.adjust("1 second");
      yield* control.setPublicUrls(["wss://tunnel.example"], "ready");
      yield* TestClock.adjust("1 second");
      yield* control.setPublicUrls([], "connecting");
      yield* TestClock.adjust("1 second");
      expect(directory.writes).toEqual([[LAN], ["wss://tunnel.example", LAN], [LAN]]);

      yield* control.setRemotePaused(true);
      yield* TestClock.adjust("1 second");
      expect(directory.writes.at(-1)).toEqual([]);
    }),
  );

  it.effect("repeats a failed write until it gets through, with the newest addresses", () =>
    Effect.gen(function* () {
      const { control, directory } = yield* harness({ meetEnabled: true });
      directory.stores = false;
      yield* control.setPublicUrls(["wss://old.example"], "ready");
      yield* TestClock.adjust("1 minute");
      yield* control.setPublicUrls(["wss://new.example"], "ready");
      yield* TestClock.adjust("1 second");
      expect(directory.writes.length).toBeGreaterThan(3);

      directory.stores = true;
      const before = directory.writes.length;
      yield* TestClock.adjust("1 hour");
      expect(directory.writes.slice(before)).toEqual([["wss://new.example"]]);
    }),
  );

  it.effect("puts local addresses in a code the tunnel can't serve, still flagged nearby", () =>
    Effect.gen(function* () {
      const { control, announced, meetAnswer } = yield* harness({ meetEnabled: true });
      yield* Deferred.succeed(meetAnswer, true);
      yield* control.setLocalUrls([LAN]);
      expect((yield* control.createPairingCode([])).nearbyOnly).toBe(true);
      expect(announced.map(({ urls }) => urls)).toEqual([[LAN]]);
    }),
  );
});

describe("N4Control pairing codes behind a quick tunnel", () => {
  /** `runTunnel` over a scripted cloudflared, with a probe that answers what the test sets. */
  const startTunnel = Effect.gen(function* () {
    const { control, announced, meetAnswer } = yield* harness({ meetEnabled: true });
    yield* Deferred.succeed(meetAnswer, true);
    const probed: string[] = [];
    const tunnel = { live: false, connected: true, online: true };
    const envs: Array<Record<string, unknown> | undefined> = [];
    const spawned = yield* Queue.unbounded<{
      readonly prints: (line: string) => Effect.Effect<unknown>;
      readonly exits: Effect.Effect<unknown>;
    }>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag === "StandardCommand") envs.push(command.options.env);
        const output = yield* Queue.unbounded<string, Cause.Done>();
        const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        yield* Queue.offer(spawned, {
          prints: (line) => Queue.offer(output, `${line}\n`),
          exits: Queue.end(output).pipe(
            Effect.andThen(Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(1))),
          ),
        });
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Deferred.await(exitCode),
          exitStatus: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.fromQueue(output).pipe(Stream.encodeText),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    yield* runTunnel(4774).pipe(
      Effect.provideService(N4Control, control),
      Effect.provideService(
        N4Cloudflared,
        N4Cloudflared.of({
          executable: () => Effect.succeedSome({ path: "cloudflared", env: {} }),
        }),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(N4TunnelProbe, (url, connectHost) =>
        Effect.sync(() => {
          // The new hostname may not exist yet, so it must not be looked up.
          expect(connectHost).toBe("trycloudflare.com");
          probed.push(url);
          return tunnel.live;
        }),
      ),
      Effect.provideService(
        N4TunnelOnline,
        Effect.sync(() => tunnel.online),
      ),
      Effect.provideService(N4TunnelConnected, (metricsAddress) =>
        Effect.sync(() => {
          expect(metricsAddress).toBe("127.0.0.1:20241");
          return tunnel.connected;
        }),
      ),
      Effect.forkScoped,
    );
    return {
      control,
      announced,
      probed,
      tunnel,
      envs,
      cloudflared: yield* Queue.take(spawned),
      spawned,
    };
  });
  const URL_LINE = "INF |  https://new-words-here.trycloudflare.com  |";
  const PUBLIC_URL = "wss://new-words-here.trycloudflare.com";

  it.effect("starts cloudflared over HTTP/2 with post-quantum key agreement", () =>
    Effect.gen(function* () {
      // QUIC never falls back when UDP is blocked, so a quick tunnel would never register.
      const { envs } = yield* startTunnel;
      expect(envs[0]).toMatchObject({
        TUNNEL_TRANSPORT_PROTOCOL: "http2",
        TUNNEL_POST_QUANTUM: "true",
      });
    }),
  );

  it.effect("holds a code until the gateway answers through the tunnel", () =>
    Effect.gen(function* () {
      const { control, announced, probed, tunnel, cloudflared } = yield* startTunnel;
      const issuing = yield* Effect.forkChild(control.createPairingCode([]));
      const connecting = yield* control.pairingRequests();
      expect(connecting.reach).toBe("connecting");
      yield* cloudflared.prints(URL_LINE);
      expect((yield* control.pairingRequests(connecting.version)).reach).toBe("confirming");
      yield* cloudflared.prints("INF Registered tunnel connection connIndex=0");
      yield* TestClock.adjust("40 seconds");
      expect(probed.length).toBeGreaterThan(5);
      expect(issuing.pollUnsafe()).toBeUndefined();
      expect((yield* control.snapshot).publicUrls).toEqual([]);

      tunnel.live = true;
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(issuing)).nearbyOnly).toBe(false);
      expect((yield* control.pairingRequests()).reach).toBe("ready");
      expect(announced.map(({ urls }) => urls)).toEqual([[PUBLIC_URL]]);
      // A healthy tunnel is only rechecked now and then.
      const probes = probed.length;
      yield* TestClock.adjust("5 minutes");
      expect(probed.length - probes).toBe(10);
      expect((yield* control.snapshot).publicUrls).toEqual([PUBLIC_URL]);
    }),
  );

  it.effect("restarts cloudflared once a confirmed tunnel stops answering", () =>
    Effect.gen(function* () {
      const { control, tunnel, cloudflared, spawned } = yield* startTunnel;
      yield* cloudflared.prints(URL_LINE);
      tunnel.live = true;
      yield* TestClock.adjust("5 seconds");
      expect((yield* control.snapshot).publicUrls).toEqual([PUBLIC_URL]);

      // A probe that fails now and then doesn't count against it.
      tunnel.live = false;
      yield* TestClock.adjust("1 minute");
      tunnel.live = true;
      yield* TestClock.adjust("30 seconds");
      expect(yield* Queue.size(spawned)).toBe(0);

      // cloudflared stays up but its tunnel is gone.
      tunnel.live = false;
      yield* TestClock.adjust("90 seconds");
      expect((yield* control.snapshot).publicUrls).toEqual([]);
      expect((yield* control.pairingRequests()).reach).toBe("connecting");
      const next = yield* Queue.take(spawned);

      tunnel.live = true;
      yield* next.prints("INF |  https://other-words.trycloudflare.com  |");
      yield* TestClock.adjust("1 second");
      expect((yield* control.snapshot).publicUrls).toEqual(["wss://other-words.trycloudflare.com"]);
    }),
  );

  it.effect("keeps a tunnel while this machine is offline, so its hostname survives", () =>
    Effect.gen(function* () {
      const { control, tunnel, cloudflared, spawned } = yield* startTunnel;
      yield* cloudflared.prints(URL_LINE);
      tunnel.live = true;
      yield* TestClock.adjust("5 seconds");

      tunnel.live = tunnel.connected = tunnel.online = false;
      yield* TestClock.adjust("20 minutes");
      expect(yield* Queue.size(spawned)).toBe(0);
      expect((yield* control.snapshot).publicUrls).toEqual([PUBLIC_URL]);

      // Back online, the tunnel gets its three probes to recover before it is replaced.
      tunnel.online = true;
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(spawned)).toBe(0);
      yield* TestClock.adjust("1 minute");
      yield* Queue.take(spawned);
    }),
  );

  it.effect("restarts an unconfirmed tunnel only once cloudflared has lost its connection", () =>
    Effect.gen(function* () {
      const { control, tunnel, cloudflared, spawned } = yield* startTunnel;
      yield* cloudflared.prints(URL_LINE);
      yield* cloudflared.prints("INF Starting metrics server on 127.0.0.1:20241/metrics");
      // Connected, but Cloudflare hasn't created the hostname yet: a restart would start over.
      yield* TestClock.adjust("30 minutes");
      expect(yield* Queue.size(spawned)).toBe(0);
      expect((yield* control.snapshot).publicUrls).toEqual([PUBLIC_URL]);

      // A short drop is cloudflared's to repair.
      tunnel.connected = false;
      yield* TestClock.adjust("1 minute");
      tunnel.connected = true;
      yield* TestClock.adjust("30 seconds");
      expect(yield* Queue.size(spawned)).toBe(0);

      tunnel.connected = false;
      yield* TestClock.adjust("2 minutes");
      const next = yield* Queue.take(spawned);
      expect((yield* control.snapshot).publicUrls).toEqual([]);

      tunnel.live = true;
      yield* next.prints("INF |  https://other-words.trycloudflare.com  |");
      yield* TestClock.adjust("1 second");
      expect((yield* control.snapshot).publicUrls).toEqual(["wss://other-words.trycloudflare.com"]);
    }),
  );

  it.effect("publishes an address it can't confirm after a while, and says so on the code", () =>
    Effect.gen(function* () {
      const { control, announced, tunnel, cloudflared } = yield* startTunnel;
      const issuing = yield* Effect.forkChild(control.createPairingCode([]));
      yield* cloudflared.prints(URL_LINE);
      yield* TestClock.adjust(TUNNEL_READY_WINDOW);
      expect((yield* Fiber.join(issuing)).nearbyOnly).toBe(true);
      expect(announced.map(({ urls }) => urls)).toEqual([[PUBLIC_URL]]);
      expect((yield* control.createPairingCode([])).nearbyOnly).toBe(true);

      tunnel.live = true;
      yield* TestClock.adjust("1 minute");
      expect((yield* control.createPairingCode([])).nearbyOnly).toBe(false);
    }),
  );

  it.effect("stops probing when cloudflared exits, then waits for the next address", () =>
    Effect.gen(function* () {
      const { control, probed, tunnel, cloudflared, spawned } = yield* startTunnel;
      const issuing = yield* Effect.forkChild(control.createPairingCode([]));
      yield* cloudflared.prints(URL_LINE);
      yield* TestClock.adjust("10 seconds");
      yield* cloudflared.exits;
      yield* TestClock.adjust("1 second");
      const probes = probed.length;
      const next = yield* Queue.take(spawned);
      tunnel.live = true;
      yield* TestClock.adjust("10 seconds");
      expect(probed).toHaveLength(probes);
      expect(issuing.pollUnsafe()).toBeUndefined();

      yield* next.prints("INF |  https://other-words.trycloudflare.com  |");
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(issuing)).nearbyOnly).toBe(false);
      expect((yield* control.snapshot).publicUrls).toEqual(["wss://other-words.trycloudflare.com"]);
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

/** The gateway side of a pending pairing, on one end of an in-memory carrier. */
const acceptOn = (socket: CarrierSocket, pending: PendingPairing) =>
  acceptPairing({
    socket,
    backend: nodeTlsBackend,
    identity: pending.identity,
    psk: pending.psk,
    claim: pending.claim,
    handle: pending.handle,
  });

/** A device spending `code` against the server's pending pairing, over an in-memory carrier. */
const startPairing = (
  control: N4Control["Service"],
  issued: { readonly code: string; readonly codeId: string },
  save?: (response: PairingResponse) => Promise<void>,
) =>
  Effect.gen(function* () {
    const pending = Option.getOrThrow(yield* control.pairingFor(issued.codeId));
    const [device, gateway] = carrierPair();
    const accepted = acceptOn(gateway, pending);
    let shown!: (code: string) => void;
    const deviceCode = new Promise<string>((resolve) => (shown = resolve));
    const result = pairDevice({
      gatewayUrl: "ws://gateway.test",
      code: issued.code,
      name: "Test phone",
      backend: nodeTlsBackend,
      randomBytes,
      createSocket: () => device,
      onConfirmationCode: shown,
      save,
    }).then(
      (response) => ({ response }),
      (error: unknown) => ({ error }),
    );
    return { device, deviceCode, result, accepted };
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

      const answered = yield* control.answerPairingRequest(request.id, true);
      expect(answered.outcome).toBe("paired");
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
      expect((yield* control.answerPairingRequest(request.id, false)).outcome).toBe("declined");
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
        void acceptOn(gateway, pending);
        // The relay knows the secret, so it completes both handshakes and passes messages on.
        void acceptPairing({
          socket: relayFront,
          backend: nodeTlsBackend,
          identity: pairingIdentity(secret),
          psk: pairingPsk(secret),
          claim: async () => true,
          handle: (request, context) =>
            pairClient({
              socket: relayBack,
              backend: nodeTlsBackend,
              randomBytes,
              identity: pairingIdentity(secret),
              psk: pairingPsk(secret),
              name: request.name,
              save: async (reply) => context.refuse(encodeJson(reply)),
            }).catch(() => undefined),
        });
        let shown!: (code: string) => void;
        const deviceCode = new Promise<string>((resolve) => (shown = resolve));
        const result = pairDevice({
          gatewayUrl: "ws://gateway.test",
          code: issued.code,
          name: "Test phone",
          backend: nodeTlsBackend,
          randomBytes,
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

  it.effect("fixes the device's code only after the server chose its nonce", () =>
    Effect.gen(function* () {
      // A server side that holds the PSK and wants to steer the code: everything it can still
      // choose (its handshake, its nonce) is fixed before the device reveals its own nonce.
      const psk = new Uint8Array(32).fill(7);
      const [device, server] = carrierPair();
      const seen: Array<{ readonly step: string; readonly value: unknown }> = [];
      const connection = acceptTls({
        backend: nodeTlsBackend,
        carrier: {
          send: (bytes) => server.send(bytes),
          close: () => server.close(),
        },
        lookup: () => psk,
      });
      server.addEventListener("message", (event) => connection.receive(event.data as Uint8Array));
      const serverNonce = new Uint8Array(32).fill(1);
      const reader = new MessageReader();
      connection.onData = (plaintext) => {
        for (const message of reader.push(plaintext)) {
          const value = decodeJson(message);
          seen.push({ step: seen.length === 0 ? "hello" : "reveal", value });
          if (seen.length === 1) connection.write(encodeMessage(encodePairingNonce(serverNonce)));
          if (seen.length === 2) connection.close();
        }
      };
      let shown: string | undefined;
      const paired = yield* Effect.promise(() =>
        pairClient({
          socket: device,
          backend: nodeTlsBackend,
          randomBytes,
          identity: "0123456789abcdef0123456789abcdef",
          psk,
          name: "Test phone",
          onConfirmationCode: (code) => (shown = code),
          save: async () => undefined,
        }).then(
          () => "paired",
          () => "closed",
        ),
      );
      expect(paired).toBe("closed");
      const hello = parsePairingHello(seen[0]!.value)!;
      const deviceNonce = parsePairingNonce(seen[1]!.value)!;
      // The hello carries only a commitment; the nonce arrives after the server's.
      expect(JSON.stringify(seen[0]!.value)).not.toContain(bytesToHex(deviceNonce));
      expect(hello.commit).toEqual(pairingCommit(deviceNonce));
      const exporter = connection.exportKeyingMaterial(PAIRING_EXPORTER_LABEL, 32);
      expect(shown).toBe(pairingConfirmationCode(exporter, deviceNonce, serverNonce));
      // Any other device nonce, which the server can't choose, gives another code.
      const otherNonce = deviceNonce.slice();
      otherNonce[0]! ^= 1;
      expect(pairingConfirmationCode(exporter, otherNonce, serverNonce)).not.toBe(shown);
    }),
  );

  it.effect("drops a device whose nonce doesn't match its commitment, raising no request", () =>
    Effect.gen(function* () {
      const { control } = yield* harness({ meetEnabled: false });
      const issued = yield* control.createPairingCode([]);
      const secret = decodePairingCode(issued.code)!;
      const pending = Option.getOrThrow(yield* control.pairingFor(issued.codeId));
      const [device, gateway] = carrierPair();
      const accepted = acceptOn(gateway, pending);
      // A device side that waits for the server's nonce, then reveals a nonce of its choosing.
      const connection = connectTls({
        backend: nodeTlsBackend,
        carrier: { send: (bytes) => device.send(bytes), close: () => device.close() },
        identity: pairingIdentity(secret),
        psk: pairingPsk(secret),
      });
      device.addEventListener("message", (event) => connection.receive(event.data as Uint8Array));
      yield* Effect.promise(() => connection.secure);
      const reader = new MessageReader();
      connection.onData = (plaintext) => {
        if (reader.push(plaintext).length > 0) {
          connection.write(encodeMessage(encodePairingNonce(new Uint8Array(32).fill(2))));
        }
      };
      const committed = new Uint8Array(32).fill(3);
      connection.write(
        encodeMessage(encodePairingHello({ name: "Liar", commit: pairingCommit(committed) })),
      );
      expect(yield* Effect.promise(() => accepted)).toBe(false);
      expect((yield* control.pairingRequests()).requests).toEqual([]);
      expect(Option.isNone(yield* control.pairingFor(issued.codeId))).toBe(true);
    }),
  );

  it.effect("forgets an allowed device that doesn't confirm it saved its keys", () =>
    Effect.gen(function* () {
      const { control } = yield* harness({ meetEnabled: false });
      const issued = yield* control.createPairingCode([]);
      const pairing = yield* startPairing(control, issued, () =>
        Promise.reject(new Error("disk full")),
      );
      const request = yield* nextRequest(control);
      const answered = yield* control.answerPairingRequest(request.id, true);
      expect(answered.outcome).toBe("failed");
      expect((yield* control.snapshot).devices).toEqual([]);
      expect(yield* Effect.promise(() => pairing.result)).toMatchObject({
        error: expect.objectContaining({ message: "disk full" }),
      });
    }),
  );

  it.effect("refuses a code that expired while its device was connecting", () =>
    Effect.gen(function* () {
      const { control } = yield* harness({ meetEnabled: false });
      const issued = yield* control.createPairingCode([]);
      const pending = Option.getOrThrow(yield* control.pairingFor(issued.codeId));
      yield* TestClock.adjust("10 minutes");
      expect(yield* Effect.promise(() => pending.claim())).toBe(false);
    }),
  );
});

/** Pairs a device end to end; the code is created and the request answered by these sessions. */
const pairNew = (
  control: N4Control["Service"],
  options: {
    readonly createdBy?: string;
    readonly allowedBy?: string;
    readonly save?: (response: PairingResponse) => Promise<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const issued = yield* control.createPairingCode([], options.createdBy);
    const pairing = yield* startPairing(control, issued, options.save);
    const request = yield* nextRequest(control);
    const answered = yield* control.answerPairingRequest(request.id, true, options.allowedBy);
    const result = yield* Effect.promise(() => pairing.result);
    const deviceId = "response" in result ? result.response.deviceId : undefined;
    const device = (yield* control.snapshot).devices.find((candidate) => candidate.id === deviceId);
    return { outcome: answered.outcome, result, deviceId, fingerprint: device?.fingerprint };
  });

describe("N4Control revocation", () => {
  it.effect("keeps a revocation pending until upstream revokes, rotating the key regardless", () =>
    Effect.gen(function* () {
      const { control, devices, auth, store } = yield* harness({ meetEnabled: false });
      const paired = yield* pairNew(control);
      expect(paired.outcome).toBe("paired");
      const deviceId = paired.deviceId!;
      const keyBefore = (yield* control.directoryNotice).directoryKey;

      auth.failRevoke = true;
      const failed = yield* Effect.flip(control.revokeDevice(deviceId));
      expect(failed._tag).toBe("N4UpstreamAuthError");
      // Not authorized any more, forgotten, and the key moved on anyway.
      expect(Option.isNone(yield* devices.authorize(deviceId))).toBe(true);
      expect((yield* control.snapshot).devices).toEqual([]);
      expect((yield* control.directoryNotice).directoryKey).not.toBe(keyBefore);
      expect(yield* devices.pendingRevocations).toEqual([
        { id: deviceId, fingerprint: paired.fingerprint },
      ]);

      // A restart retries it on its own.
      auth.revokedSessions.length = 0;
      yield* harness({ meetEnabled: false, store, upstream: auth });
      yield* TestClock.adjust(0);
      expect(auth.revokedSessions).toEqual([paired.fingerprint]);

      // So does revoking the same id again, which no longer says "not found".
      auth.failRevoke = false;
      const again = yield* control.revokeDevice(deviceId);
      expect(again.devices).toEqual([]);
      expect(auth.revokedSessions.at(-1)).toBe(paired.fingerprint);
      expect(yield* devices.pendingRevocations).toEqual([]);
      const gone = yield* Effect.flip(control.revokeDevice(deviceId));
      expect(gone._tag).toBe("N4DeviceNotFoundError");
    }),
  );

  it.effect("finishes earlier pending revocations when another device is revoked", () =>
    Effect.gen(function* () {
      const { control, devices, auth } = yield* harness({ meetEnabled: false });
      const first = yield* pairNew(control);
      const second = yield* pairNew(control);
      auth.failRevoke = true;
      yield* Effect.flip(control.revokeDevice(first.deviceId!));
      auth.failRevoke = false;
      auth.revokedSessions.length = 0;
      yield* control.revokeDevice(second.deviceId!);
      expect(auth.revokedSessions.toSorted()).toEqual(
        [first.fingerprint, second.fingerprint].toSorted(),
      );
      expect(yield* devices.pendingRevocations).toEqual([]);
    }),
  );

  it.effect("revokes the devices a device paired, and their upstream sessions", () =>
    Effect.gen(function* () {
      const { control, auth } = yield* harness({ meetEnabled: false });
      const phone = yield* pairNew(control);
      auth.sessions.set("phone-session", n4SessionLabel("Test phone", phone.fingerprint!));
      // The phone makes a code and allows the request itself.
      const child = yield* pairNew(control, {
        createdBy: "phone-session",
        allowedBy: "phone-session",
      });
      expect(child.outcome).toBe("paired");
      auth.sessions.set("child-session", n4SessionLabel("Test phone", child.fingerprint!));
      // The child pairs a grandchild, allowed by the owner.
      const grandchild = yield* pairNew(control, { createdBy: "child-session" });
      const bystander = yield* pairNew(control);
      expect((yield* control.snapshot).devices).toHaveLength(4);

      auth.revokedSessions.length = 0;
      const after = yield* control.revokeDevice(phone.deviceId!);
      expect(after.devices.map((device) => device.id)).toEqual([bystander.deviceId]);
      expect(auth.revokedSessions.toSorted()).toEqual(
        [phone.fingerprint, child.fingerprint, grandchild.fingerprint].toSorted(),
      );
    }),
  );

  it.effect("counts a device that only allowed the pairing as its parent", () =>
    Effect.gen(function* () {
      const { control, auth } = yield* harness({ meetEnabled: false });
      const phone = yield* pairNew(control);
      auth.sessions.set("phone-session", n4SessionLabel("Test phone", phone.fingerprint!));
      const child = yield* pairNew(control, { allowedBy: "phone-session" });
      expect(child.outcome).toBe("paired");
      expect((yield* control.revokeDevice(phone.deviceId!)).devices).toEqual([]);
    }),
  );

  it.effect("drops codes a revoked device made, and lets no stale device session make one", () =>
    Effect.gen(function* () {
      const { control, auth } = yield* harness({ meetEnabled: false });
      const phone = yield* pairNew(control);
      auth.sessions.set("phone-session", n4SessionLabel("Test phone", phone.fingerprint!));
      const issued = yield* control.createPairingCode([], "phone-session");
      yield* control.revokeDevice(phone.deviceId!);
      expect(Option.isNone(yield* control.pairingFor(issued.codeId))).toBe(true);
      const refused = yield* Effect.flip(control.createPairingCode([], "phone-session"));
      expect(refused._tag).toBe("N4DeviceNotFoundError");
    }),
  );

  it.effect("refuses a pairing whose parent was revoked while it waited for approval", () =>
    Effect.gen(function* () {
      const { control, auth } = yield* harness({ meetEnabled: false });
      const phone = yield* pairNew(control);
      auth.sessions.set("phone-session", n4SessionLabel("Test phone", phone.fingerprint!));
      const issued = yield* control.createPairingCode([], "phone-session");
      const pairing = yield* startPairing(control, issued);
      const request = yield* nextRequest(control);
      yield* control.revokeDevice(phone.deviceId!);
      expect(refusalOf(yield* Effect.promise(() => pairing.result))).toBe("declined");
      expect((yield* control.pairingRequests()).requests).toEqual([]);
      const late = yield* Effect.flip(control.answerPairingRequest(request.id, true));
      expect(late._tag).toBe("N4PairingRequestNotFoundError");
      expect((yield* control.snapshot).devices).toEqual([]);
    }),
  );
});

describe("N4Control failed pairing", () => {
  it.effect("revokes the credential and any session made from it when the device doesn't ack", () =>
    Effect.gen(function* () {
      const { control, devices, auth } = yield* harness({ meetEnabled: false });
      const failed = yield* pairNew(control, { save: () => Promise.reject(new Error("no ack")) });
      expect(failed.outcome).toBe("failed");
      const [credentialId, label] = [...auth.issued][0]!;
      const fingerprint = parseN4SessionLabel(label)!.fingerprint;
      expect(auth.revokedCredentials).toEqual([credentialId]);
      expect(auth.revokedSessions).toEqual([fingerprint]);
      expect((yield* control.snapshot).devices).toEqual([]);
      expect(yield* devices.pendingRevocations).toEqual([]);
    }),
  );

  it.effect("keeps retrying a failed pairing's upstream revocation", () =>
    Effect.gen(function* () {
      const { control, devices, auth } = yield* harness({ meetEnabled: false });
      auth.failRevoke = true;
      const failed = yield* pairNew(control, { save: () => Promise.reject(new Error("no ack")) });
      expect(failed.outcome).toBe("failed");
      const fingerprint = parseN4SessionLabel([...auth.issued.values()][0])!.fingerprint;
      expect((yield* devices.pendingRevocations).map((entry) => entry.fingerprint)).toEqual([
        fingerprint,
      ]);
    }),
  );

  it.effect("refuses a device when remote access is paused after the owner allowed it", () =>
    Effect.gen(function* () {
      const { control, auth } = yield* harness({ meetEnabled: false });
      auth.onIssue = Effect.orDie(Effect.asVoid(control.setRemotePaused(true)));
      const issued = yield* control.createPairingCode([]);
      const pairing = yield* startPairing(control, issued);
      const request = yield* nextRequest(control);
      const answered = yield* control.answerPairingRequest(request.id, true);
      expect(answered.outcome).toBe("failed");
      expect(refusalOf(yield* Effect.promise(() => pairing.result))).toBe("declined");
      expect((yield* control.snapshot).devices).toEqual([]);
      expect(auth.revokedCredentials).toEqual([...auth.issued.keys()]);
    }),
  );
});

describe("N4Devices revocation", () => {
  it.effect("stops authorizing a revoked device even when saving the revocation fails", () =>
    Effect.gen(function* () {
      const store = new Map<string, Uint8Array>();
      const failing = { writes: false };
      const context = yield* Layer.build(
        layerDevices.pipe(
          Layer.provide(
            Layer.succeed(
              N4Secrets,
              N4Secrets.of({
                get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
                set: (name, value) =>
                  failing.writes
                    ? Effect.fail(new N4SecretsError({ secret: name, cause: "disk full" }))
                    : Effect.sync(() => void store.set(name, value)),
                getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
              }),
            ),
          ),
        ),
      );
      const devices = Context.get(context, N4Devices);
      const id = "00000000-0000-4000-8000-000000000000";
      yield* devices.add({ id, name: "Phone", psk: "AAAA", pairedAt: "2026-01-01T00:00:00Z" });
      expect(Option.isSome(yield* devices.authorize(id))).toBe(true);
      failing.writes = true;
      const failed = yield* Effect.flip(devices.revoke([{ id, fingerprint: "f" }]));
      expect(failed._tag).toBe("N4DeviceStoreError");
      expect(Option.isNone(yield* devices.authorize(id))).toBe(true);
    }),
  );
});
