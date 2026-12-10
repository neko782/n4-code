import {
  AuthRelayWriteScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { randomBytes } from "@noble/hashes/utils.js";

import type {
  N4DevicesSnapshot,
  N4GatewayUnavailable,
  N4PairingAnswer,
  N4PairingCode,
  N4PairingOutcome,
  N4PairingRequest,
  N4PairingRequests,
  N4PublicReach,
} from "../api.ts";
import { discoveryLookupId, type DiscoverySecret } from "../discovery.ts";
import type { PairingContext } from "../handshake.ts";
import type { PendingPairing, RunningGateway } from "../node/gateway.ts";
import {
  bytesToHex,
  encodeJson,
  deviceFingerprint,
  encodePairingCode,
  n4SessionLabel,
  PAIRING_APPROVAL_TIMEOUT_MS,
  PAIRING_SECRET_LEN,
  pairingIdentity,
  pairingLookupId,
  pairingPsk,
  type PairingRefusal,
  type PairingRequest,
  type PairingResponse,
} from "../pairing.ts";
import {
  decodeKey,
  encodeKey,
  N4Devices,
  N4DeviceStoreError,
  N4Secrets,
  N4SecretsError,
} from "./devices.ts";
import { N4Meet } from "./meet.ts";

const PAIRING_TTL = Duration.minutes(10);
// Cloudflare answers for a new quick tunnel 5 to 105 s after it has its URL, mostly within 45 s.
export const TUNNEL_READY_WINDOW = Duration.seconds(90);
// A new code is shown once a device away from the LAN can find it: the tunnel answers and n4-meet
// holds the code's record. Past this, it is shown anyway, marked as reachable nearby only.
// Clients must wait longer than this for the code (PAIRING_CODE_TIMEOUT_MS in n4-client).
export const PAIRING_READY_WAIT = Duration.sum(TUNNEL_READY_WINDOW, Duration.seconds(10));
const MAX_PENDING_CODES = 8;
const PAIRING_APPROVAL_TIMEOUT = Duration.millis(PAIRING_APPROVAL_TIMEOUT_MS);
// A client waiting for pairing requests gets an answer at least this often.
const PAIRING_REQUESTS_WAIT = Duration.seconds(25);
const DIRECTORY_KEY_SECRET = "n4-directory";
// Keys rotated away from, newest first. Kept only so devices that were offline during a
// revocation still find the server on the LAN, connect, and receive the current key.
const PREVIOUS_DIRECTORY_KEYS_SECRET = "n4-directory-previous";
const MAX_PREVIOUS_DIRECTORY_KEYS = 8;
const DIRECTORY_KEY_LEN = 32;
const DEVICE_PSK_LEN = 32;
// No heartbeats: a record outlives a week of silence, and a running server rewrites it weekly.
const DIRECTORY_TTL = Duration.days(30);
const DIRECTORY_REFRESH = Duration.days(7);

/** The upstream server's auth, as N4 pairing and revocation use it. The server hook adapts it. */
// N4 turns T3's relay off, so a paired device gets no authority over it (the standard scopes
// already leave out relay:configure).
const PAIRED_DEVICE_SCOPES: ReadonlySet<AuthEnvironmentScope> = new Set(
  AuthStandardClientScopes.filter((scope) => scope !== AuthRelayWriteScope),
);

/** What a device paired by a caller with these scopes may do. */
export const pairedDeviceScopes = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
): ReadonlyArray<AuthEnvironmentScope> => scopes.filter((scope) => PAIRED_DEVICE_SCOPES.has(scope));

export class N4UpstreamAuth extends Context.Service<
  N4UpstreamAuth,
  {
    readonly serverName: Effect.Effect<string>;
    /** A one-time upstream pairing credential the device redeems through the tunnel. */
    readonly issueCredential: (input: {
      readonly label: string;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    }) => Effect.Effect<string, N4UpstreamAuthError>;
    /** Revokes the upstream sessions whose client label names this device fingerprint. */
    readonly revokeSessions: (fingerprint: string) => Effect.Effect<number, N4UpstreamAuthError>;
  }
>()("@t3tools/n4-gateway/server/control/N4UpstreamAuth") {}

export class N4UpstreamAuthError extends Schema.TaggedError<N4UpstreamAuthError>()(
  "N4UpstreamAuthError",
  { operation: Schema.Literals(["issue", "revoke"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return this.operation === "issue"
      ? "Failed to issue an upstream pairing credential."
      : "Failed to revoke the device's upstream sessions.";
  }
}

export class N4DeviceNotFoundError extends Schema.TaggedError<N4DeviceNotFoundError>()(
  "N4DeviceNotFoundError",
  { deviceId: Schema.String },
) {
  override get message(): string {
    return "No paired device has that id.";
  }
}

export class N4RemotePausedError extends Schema.TaggedError<N4RemotePausedError>()(
  "N4RemotePausedError",
  {},
) {
  override get message(): string {
    return "Remote access is paused. Resume it to pair a device.";
  }
}

export class N4PairingRequestNotFoundError extends Schema.TaggedError<N4PairingRequestNotFoundError>()(
  "N4PairingRequestNotFoundError",
  { requestId: Schema.String },
) {
  override get message(): string {
    return "That pairing request is no longer waiting. It was answered, timed out or the device left.";
  }
}

/** Whether the public URLs may still start working soon, so new codes wait for them. */
export const isReachPending = (status: N4PublicReach): boolean =>
  status !== "ready" && status !== "unconfirmed";

export type N4ControlError =
  | N4DeviceStoreError
  | N4DeviceNotFoundError
  | N4PairingRequestNotFoundError
  | N4UpstreamAuthError
  | N4RemotePausedError
  | N4SecretsError;

interface PendingCode {
  readonly secret: Uint8Array;
  readonly expiresAt: DateTime.Utc;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

interface PendingApproval {
  readonly request: N4PairingRequest;
  readonly answer: Deferred.Deferred<boolean>;
  /** How the pairing ended, once the device confirmed it saved its keys or it didn't. */
  readonly outcome: Deferred.Deferred<N4PairingOutcome>;
}

export class N4Control extends Context.Service<
  N4Control,
  {
    readonly snapshot: Effect.Effect<N4DevicesSnapshot>;
    readonly renameDevice: (
      deviceId: string,
      name: string,
    ) => Effect.Effect<N4DevicesSnapshot, N4ControlError>;
    /**
     * Forgets the device and its PSK, drops its live sessions, revokes its upstream sessions,
     * and rotates the directory key so it can no longer find the server through n4-meet.
     */
    readonly revokeDevice: (deviceId: string) => Effect.Effect<N4DevicesSnapshot, N4ControlError>;
    /** Pausing closes every live session; paired devices stay paired. */
    readonly setRemotePaused: (paused: boolean) => Effect.Effect<N4DevicesSnapshot, N4ControlError>;
    /** A single-use code; the paired device gets the caller's scopes, within `pairedDeviceScopes`. */
    readonly createPairingCode: (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
    ) => Effect.Effect<N4PairingCode, N4ControlError>;
    /**
     * Devices waiting for the owner to allow them, and how far the tunnel is. With `since`, waits until the list's version
     * differs from it, for at most about 25 s.
     */
    readonly pairingRequests: (since?: number) => Effect.Effect<N4PairingRequests>;
    /**
     * Allows or denies a waiting device and reports how it ended: an allowed device counts as
     * paired only once it confirms it saved its keys, within a few seconds.
     */
    readonly answerPairingRequest: (
      requestId: string,
      allow: boolean,
    ) => Effect.Effect<N4PairingAnswer, N4PairingRequestNotFoundError>;
    /**
     * The gateway's view of a pending code, consumed by the first device that proves it. The
     * device is stored only once the owner allows it, within about 60 s, while it stays connected.
     */
    readonly pairingFor: (lookupId: string) => Effect.Effect<Option.Option<PendingPairing>>;
    /** The secret a LAN discovery lookup names: a pending code or the directory key. */
    readonly discoverySecretFor: (
      lookupId: string,
    ) => Effect.Effect<Option.Option<DiscoverySecret>>;
    readonly attachGateway: (gateway: Option.Option<RunningGateway>) => Effect.Effect<void>;
    /** Records why the gateway could not start, for Sharing & access and `n4 devices`. */
    readonly gatewayFailed: (failure: N4GatewayUnavailable) => Effect.Effect<void>;
    /** The notice every new session gets, so devices offline during a rotation catch up. */
    readonly directoryNotice: Effect.Effect<{ readonly directoryKey: string }>;
    /** Where devices outside the LAN reach the gateway now, as the tunnel or config says. */
    readonly setPublicUrls: (
      urls: ReadonlyArray<string>,
      status: N4PublicReach,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/n4-gateway/server/control/N4Control") {}

export const layerControl = Layer.effect(
  N4Control,
  Effect.gen(function* () {
    const devices = yield* N4Devices;
    const secrets = yield* N4Secrets;
    const directoryKey = yield* Ref.make(
      yield* secrets.getOrCreateRandom(DIRECTORY_KEY_SECRET, DIRECTORY_KEY_LEN),
    );
    const previousDirectoryKeys = yield* Ref.make(
      Option.match(yield* secrets.get(PREVIOUS_DIRECTORY_KEYS_SECRET), {
        onNone: () => [] as Uint8Array[],
        onSome: (bytes) =>
          Array.from({ length: Math.floor(bytes.length / DIRECTORY_KEY_LEN) }, (_, index) =>
            bytes.slice(index * DIRECTORY_KEY_LEN, (index + 1) * DIRECTORY_KEY_LEN),
          ),
      }),
    );
    const upstream = yield* N4UpstreamAuth;
    const gateway = yield* Ref.make(Option.none<RunningGateway>());
    const gatewayUnavailable = yield* Ref.make<N4GatewayUnavailable | null>(null);
    const pending = yield* Ref.make(new Map<string, PendingCode>());
    const meet = yield* N4Meet;
    const reach = yield* SubscriptionRef.make<{
      readonly urls: ReadonlyArray<string>;
      readonly status: N4PublicReach;
    }>({ urls: [], status: "ready" });
    const publicUrls = Effect.map(SubscriptionRef.get(reach), (current) => current.urls);
    const approvals = yield* SubscriptionRef.make<{
      readonly version: number;
      readonly pending: ReadonlyArray<PendingApproval>;
      readonly reach: N4PublicReach;
    }>({ version: 0, pending: [], reach: "ready" });
    const scope = yield* Effect.scope;
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const directorySubject = Effect.map(Ref.get(directoryKey), (secret): DiscoverySecret => ({
      kind: "directory",
      secret,
    }));

    // Paused or unreachable servers withdraw their record, so lookups stop pointing anywhere.
    const announceDirectory = Effect.gen(function* () {
      const urls = (yield* devices.remotePaused) ? [] : yield* publicUrls;
      yield* meet.announce(yield* directorySubject, urls, DIRECTORY_TTL);
    });
    if (meet.enabled) {
      yield* Effect.gen(function* () {
        if ((yield* publicUrls).length > 0) yield* announceDirectory;
      }).pipe(
        Effect.delay(DIRECTORY_REFRESH),
        Effect.repeat(Schedule.forever),
        Effect.forkIn(scope),
      );
    }

    const snapshot = Effect.gen(function* () {
      const running = yield* Ref.get(gateway);
      const online = new Set(
        Option.match(running, { onNone: () => [], onSome: (live) => live.connectedDevices() }),
      );
      return {
        remotePaused: yield* devices.remotePaused,
        publicUrls: yield* publicUrls,
        gatewayPort: Option.match(running, { onNone: () => null, onSome: (live) => live.port }),
        gatewayUnavailable: Option.isSome(running) ? null : yield* Ref.get(gatewayUnavailable),
        devices: (yield* devices.list).map((device) => ({
          id: device.id,
          name: device.name,
          fingerprint: deviceFingerprint(device.id, decodeKey(device.psk)),
          pairedAt: device.pairedAt,
          lastSeenAt: device.lastSeenAt ?? null,
          online: online.has(device.id),
        })),
      } satisfies N4DevicesSnapshot;
    });

    const closeSessions = (match: (deviceId: string) => boolean) =>
      Ref.get(gateway).pipe(
        Effect.map(Option.match({ onNone: () => 0, onSome: (live) => live.closeSessions(match) })),
      );

    // The revoked device still holds the old key: withdraw its record and move to a new one.
    // Online devices get the new key now; the rest get it on their next session.
    const rotateDirectoryKey = Effect.gen(function* () {
      const old = yield* Ref.get(directoryKey);
      const next = randomBytes(DIRECTORY_KEY_LEN);
      const previous = [old, ...(yield* Ref.get(previousDirectoryKeys))].slice(
        0,
        MAX_PREVIOUS_DIRECTORY_KEYS,
      );
      yield* secrets.set(
        PREVIOUS_DIRECTORY_KEYS_SECRET,
        new Uint8Array(previous.flatMap((key) => [...key])),
      );
      yield* secrets.set(DIRECTORY_KEY_SECRET, next);
      yield* Ref.set(previousDirectoryKeys, previous);
      yield* Ref.set(directoryKey, next);
      const live = yield* Ref.get(gateway);
      if (Option.isSome(live)) live.value.broadcast({ directoryKey: bytesToHex(next) });
      if (meet.enabled) {
        yield* Effect.forkIn(
          meet
            .announce({ kind: "directory", secret: old }, [], DIRECTORY_TTL)
            .pipe(Effect.andThen(announceDirectory)),
          scope,
        );
      }
    });

    const renameDevice = Effect.fn("N4Control.renameDevice")(function* (
      deviceId: string,
      name: string,
    ) {
      if (!(yield* devices.rename(deviceId, name.trim()))) {
        return yield* new N4DeviceNotFoundError({ deviceId });
      }
      return yield* snapshot;
    });

    const revokeDevice = Effect.fn("N4Control.revokeDevice")(function* (deviceId: string) {
      const removed = yield* devices.remove(deviceId);
      if (Option.isNone(removed)) return yield* new N4DeviceNotFoundError({ deviceId });
      yield* closeSessions((id) => id === deviceId);
      yield* upstream.revokeSessions(deviceFingerprint(deviceId, decodeKey(removed.value.psk)));
      yield* rotateDirectoryKey;
      yield* Effect.logInfo("N4 device revoked", { deviceId });
      return yield* snapshot;
    });

    const setRemotePaused = Effect.fn("N4Control.setRemotePaused")(function* (paused: boolean) {
      yield* devices.setRemotePaused(paused);
      if (paused) {
        yield* closeSessions(() => true);
        yield* Ref.set(pending, new Map());
        const waiting = (yield* SubscriptionRef.get(approvals)).pending;
        yield* Effect.forEach(waiting, (approval) => Deferred.succeed(approval.answer, false), {
          discard: true,
        });
      }
      yield* Effect.logInfo(paused ? "N4 remote access paused" : "N4 remote access resumed");
      yield* Effect.forkIn(announceDirectory, scope);
      return yield* snapshot;
    });

    const livePending = Effect.gen(function* () {
      const now = yield* DateTime.now;
      return yield* Ref.updateAndGet(
        pending,
        (codes) =>
          new Map([...codes].filter(([, code]) => DateTime.isGreaterThan(code.expiresAt, now))),
      );
    });

    // Waits while the tunnel starts, then publishes the code's record. True once a device
    // anywhere can use it; an unconfirmed address is still published, in case it works for them.
    const announcePairing = (secret: Uint8Array) =>
      SubscriptionRef.changes(reach).pipe(
        Stream.filter((current) => !isReachPending(current.status)),
        Stream.runHead,
        Effect.flatMap((ready) => {
          if (Option.isNone(ready) || ready.value.urls.length === 0) return Effect.succeed(false);
          const { urls, status } = ready.value;
          return meet
            .announce({ kind: "pairing", secret }, urls, PAIRING_TTL)
            .pipe(Effect.map((announced) => announced && status === "ready"));
        }),
      );

    const createPairingCode = Effect.fn("N4Control.createPairingCode")(function* (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
    ) {
      if (yield* devices.remotePaused) return yield* new N4RemotePausedError({});
      const secret = randomBytes(PAIRING_SECRET_LEN);
      const expiresAt = DateTime.addDuration(yield* DateTime.now, PAIRING_TTL);
      const codes = yield* livePending;
      // Only the newest few codes stay valid, so a forgotten dialog does not leave many open.
      const kept = [...codes].slice(-(MAX_PENDING_CODES - 1));
      yield* Ref.set(
        pending,
        new Map([
          ...kept,
          [pairingLookupId(secret), { secret, expiresAt, scopes: pairedDeviceScopes(scopes) }],
        ]),
      );
      const announced = meet.enabled
        ? yield* announcePairing(secret).pipe(
            Effect.timeoutOption(PAIRING_READY_WAIT),
            Effect.map(Option.getOrElse(() => false)),
          )
        : false;
      return {
        code: encodePairingCode(secret),
        codeId: pairingLookupId(secret),
        expiresAt: DateTime.formatIso(expiresAt),
        nearbyOnly: !announced,
      };
    });

    const completePairing = Effect.fn("N4Control.completePairing")(function* (
      code: PendingCode,
      request: PairingRequest,
      context: PairingContext,
    ) {
      const deviceId = SecureRandom.uuidV4Unsafe();
      const psk = randomBytes(DEVICE_PSK_LEN);
      const fingerprint = deviceFingerprint(deviceId, psk);
      const credential = yield* upstream.issueCredential({
        label: n4SessionLabel(request.name, fingerprint),
        scopes: code.scopes,
      });
      yield* devices.add({
        id: deviceId,
        name: request.name,
        psk: encodeKey(psk),
        pairedAt: DateTime.formatIso(yield* DateTime.now),
      });
      const response: PairingResponse = {
        deviceId,
        serverName: yield* upstream.serverName,
        psk: bytesToHex(psk),
        directoryKey: bytesToHex(yield* Ref.get(directoryKey)),
        credential,
      };
      // Stored first, so the device can connect as soon as it confirms. Without its confirmation
      // nobody holds these keys: forget the device again.
      const confirmed = yield* Effect.promise(() => context.deliver(encodeJson(response)));
      if (!confirmed) {
        yield* devices.remove(deviceId);
        yield* closeSessions((id) => id === deviceId);
        yield* Effect.logWarning("N4 device did not confirm pairing; forgotten", { deviceId });
        return "failed" as const;
      }
      yield* Effect.logInfo("N4 device paired", { deviceId, fingerprint });
      return "paired" as const;
    });

    const pairingRequestsNow = Effect.map(SubscriptionRef.get(approvals), (state) => ({
      version: state.version,
      reach: state.reach,
      requests: state.pending.map((approval) => approval.request),
    }));

    const removeApproval = (approval: PendingApproval) =>
      SubscriptionRef.update(approvals, (state) =>
        state.pending.includes(approval)
          ? {
              ...state,
              version: state.version + 1,
              pending: state.pending.filter((other) => other !== approval),
            }
          : state,
      );

    const pairingRequests = Effect.fn("N4Control.pairingRequests")(function* (since?: number) {
      if (since !== undefined) {
        yield* SubscriptionRef.changes(approvals).pipe(
          Stream.filter((state) => state.version !== since),
          Stream.runHead,
          Effect.timeoutOption(PAIRING_REQUESTS_WAIT),
        );
      }
      return yield* pairingRequestsNow;
    });

    const answerPairingRequest = Effect.fn("N4Control.answerPairingRequest")(function* (
      requestId: string,
      allow: boolean,
    ) {
      const approval = (yield* SubscriptionRef.get(approvals)).pending.find(
        (candidate) => candidate.request.id === requestId,
      );
      if (!approval) return yield* new N4PairingRequestNotFoundError({ requestId });
      yield* Deferred.succeed(approval.answer, allow);
      yield* removeApproval(approval);
      const outcome = yield* Deferred.await(approval.outcome);
      return { ...(yield* pairingRequestsNow), outcome };
    });

    // Holds the pairing open until the owner answers, the device leaves, or the time runs out.
    const awaitApproval = Effect.fn("N4Control.awaitApproval")(function* (
      code: PendingCode,
      codeId: string,
      request: PairingRequest,
      context: PairingContext,
    ) {
      const approval: PendingApproval = {
        request: {
          id: SecureRandom.uuidV4Unsafe(),
          codeId,
          deviceName: request.name,
          code: context.code,
          expiresAt: DateTime.formatIso(
            DateTime.addDuration(yield* DateTime.now, PAIRING_APPROVAL_TIMEOUT),
          ),
        },
        answer: yield* Deferred.make<boolean>(),
        outcome: yield* Deferred.make<N4PairingOutcome>(),
      };
      yield* SubscriptionRef.update(approvals, (state) => ({
        ...state,
        version: state.version + 1,
        pending: [...state.pending, approval],
      }));
      yield* Effect.logInfo("N4 pairing waits for approval", { requestId: approval.request.id });
      const answer = yield* Deferred.await(approval.answer).pipe(
        Effect.map((allow): "allowed" | PairingRefusal => (allow ? "allowed" : "declined")),
        Effect.timeoutOption(PAIRING_APPROVAL_TIMEOUT),
        Effect.map(Option.getOrElse((): "allowed" | PairingRefusal | "gone" => "timeout")),
        Effect.raceFirst(Effect.promise(() => context.closed).pipe(Effect.as("gone" as const))),
        Effect.ensuring(removeApproval(approval)),
      );
      const outcome: N4PairingOutcome = yield* Effect.gen(function* () {
        if (answer === "gone") return "failed" as const;
        if (answer !== "allowed") {
          context.refuse(encodeJson({ refused: answer }));
          return "declined" as const;
        }
        return yield* completePairing(code, request, context);
      }).pipe(
        Effect.onExit((exit) =>
          Deferred.succeed(approval.outcome, exit._tag === "Success" ? exit.value : "failed"),
        ),
      );
      yield* Effect.logInfo("N4 pairing request ended", {
        requestId: approval.request.id,
        answer,
        outcome,
      });
    });

    const pairingFor = Effect.fn("N4Control.pairingFor")(function* (lookupId: string) {
      if (yield* devices.remotePaused) return Option.none<PendingPairing>();
      const code = (yield* livePending).get(lookupId);
      if (!code) return Option.none<PendingPairing>();
      return Option.some<PendingPairing>({
        identity: pairingIdentity(code.secret),
        psk: pairingPsk(code.secret),
        // Single use: the first device that proves the code spends it, success or not. The
        // handshake may finish after the code expired; then nobody gets it.
        claim: () =>
          run(
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const spent = yield* Ref.modify(pending, (codes) => {
                const next = new Map(codes);
                return [next.delete(lookupId), next] as const;
              });
              return spent && DateTime.isGreaterThan(code.expiresAt, now);
            }),
          ),
        handle: (request, context) =>
          run(
            awaitApproval(code, lookupId, request, context).pipe(
              Effect.catchCause((cause) => Effect.logWarning("N4 pairing failed", { cause })),
            ),
          ),
      });
    });

    const discoverySecretFor = Effect.fn("N4Control.discoverySecretFor")(function* (
      lookupId: string,
    ) {
      if (yield* devices.remotePaused) return Option.none<DiscoverySecret>();
      const keys = [yield* Ref.get(directoryKey), ...(yield* Ref.get(previousDirectoryKeys))];
      for (const secret of keys) {
        const subject: DiscoverySecret = { kind: "directory", secret };
        if (discoveryLookupId(subject) === lookupId) return Option.some(subject);
      }
      for (const code of (yield* livePending).values()) {
        const subject: DiscoverySecret = { kind: "pairing", secret: code.secret };
        if (discoveryLookupId(subject) === lookupId) return Option.some(subject);
      }
      return Option.none<DiscoverySecret>();
    });

    return N4Control.of({
      discoverySecretFor,
      snapshot,
      renameDevice,
      revokeDevice,
      setRemotePaused,
      createPairingCode,
      pairingRequests,
      answerPairingRequest,
      pairingFor,
      directoryNotice: Effect.map(Ref.get(directoryKey), (key) => ({
        directoryKey: bytesToHex(key),
      })),
      attachGateway: Effect.fn("N4Control.attachGateway")(function* (
        running: Option.Option<RunningGateway>,
      ) {
        yield* Ref.set(gateway, running);
        if (Option.isSome(running)) yield* Ref.set(gatewayUnavailable, null);
      }),
      gatewayFailed: Effect.fn("N4Control.gatewayFailed")(function* (failure) {
        yield* Ref.set(gatewayUnavailable, failure);
      }),
      setPublicUrls: Effect.fn("N4Control.setPublicUrls")(function* (
        urls: ReadonlyArray<string>,
        status: N4PublicReach,
      ) {
        const previous = yield* SubscriptionRef.getAndSet(reach, { urls, status });
        if (previous.status !== status) {
          yield* SubscriptionRef.update(approvals, (state) => ({
            ...state,
            version: state.version + 1,
            reach: status,
          }));
        }
        if (previous.urls.join("\n") === urls.join("\n")) return;
        yield* Effect.logInfo("N4 gateway public addresses", { urls, status });
        yield* Effect.forkIn(announceDirectory, scope);
      }),
    });
  }),
);
