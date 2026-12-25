import {
  AuthRelayWriteScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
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
  parseN4SessionLabel,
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
  type N4Revocation,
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
// A write that failed, say because the network was down, is repeated until it gets through.
const DIRECTORY_RETRY = Schedule.exponential(Duration.seconds(5)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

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
    }) => Effect.Effect<{ readonly id: string; readonly credential: string }, N4UpstreamAuthError>;
    /** Revokes an issued credential that was not redeemed yet; a spent one is left alone. */
    readonly revokeCredential: (id: string) => Effect.Effect<void, N4UpstreamAuthError>;
    /** Revokes the upstream sessions whose client label names this device fingerprint. */
    readonly revokeSessions: (fingerprint: string) => Effect.Effect<number, N4UpstreamAuthError>;
    /** The client label of an upstream session, if it still exists. */
    readonly sessionLabel: (
      sessionId: string,
    ) => Effect.Effect<Option.Option<string>, N4UpstreamAuthError>;
  }
>()("@t3tools/n4-gateway/server/control/N4UpstreamAuth") {}

export class N4UpstreamAuthError extends Schema.TaggedError<N4UpstreamAuthError>()(
  "N4UpstreamAuthError",
  { operation: Schema.Literals(["issue", "revoke", "lookup"]), cause: Schema.Defect() },
) {
  override get message(): string {
    switch (this.operation) {
      case "issue":
        return "Failed to issue an upstream pairing credential.";
      case "revoke":
        return "Failed to revoke the device's upstream sessions.";
      case "lookup":
        return "Failed to look up the caller's upstream session.";
    }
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
  /** The paired device whose session created the code, if one did. */
  readonly parentIds: ReadonlyArray<string>;
}

interface PairingAnswer {
  readonly allow: boolean;
  /** The paired device whose session allowed the pairing, if one did. */
  readonly parentIds: ReadonlyArray<string>;
}

interface PendingApproval {
  readonly request: N4PairingRequest;
  readonly code: PendingCode;
  readonly answer: Deferred.Deferred<PairingAnswer>;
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
     * Forgets the device, the devices it paired, their PSKs and sessions, and rotates the
     * directory key. Every step runs even when one fails, and the device is refused at once; a
     * failed step is retried on the next revocation, on startup, or by revoking the id again.
     */
    readonly revokeDevice: (deviceId: string) => Effect.Effect<N4DevicesSnapshot, N4ControlError>;
    /** Pausing closes every live session; paired devices stay paired. */
    readonly setRemotePaused: (paused: boolean) => Effect.Effect<N4DevicesSnapshot, N4ControlError>;
    /**
     * A single-use code; the paired device gets the caller's scopes, within `pairedDeviceScopes`.
     * When the caller's upstream session belongs to a paired device, the new device is its child.
     */
    readonly createPairingCode: (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
      callerSessionId?: string,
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
      callerSessionId?: string,
    ) => Effect.Effect<N4PairingAnswer, N4ControlError>;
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
    /** Where devices on this machine's networks reach the gateway now. */
    readonly setLocalUrls: (urls: ReadonlyArray<string>) => Effect.Effect<void>;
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
    const localUrls = yield* Ref.make<ReadonlyArray<string>>([]);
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

    // Local addresses follow the public ones: devices that can't search the LAN themselves
    // (phones) find the server there while a tunnel is down or its hostname doesn't exist yet.
    // Paused or unreachable servers withdraw their record, so lookups stop pointing anywhere.
    const directoryUrls = Effect.gen(function* () {
      if (yield* devices.remotePaused) return [];
      return [...(yield* publicUrls), ...(yield* Ref.get(localUrls))];
    });
    // One writer, so a newer state replaces an older one still being retried.
    const directoryWrite = yield* FiberHandle.make();
    const announceDirectory = meet.enabled
      ? Effect.gen(function* () {
          return yield* meet.announce(yield* directorySubject, yield* directoryUrls, DIRECTORY_TTL);
        }).pipe(
          Effect.repeat({ schedule: DIRECTORY_RETRY, until: (stored) => stored }),
          FiberHandle.run(directoryWrite),
          Effect.asVoid,
        )
      : Effect.void;
    if (meet.enabled) {
      yield* Effect.gen(function* () {
        if ((yield* directoryUrls).length > 0) yield* announceDirectory;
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
          meet.announce({ kind: "directory", secret: old }, [], DIRECTORY_TTL),
          scope,
        );
        yield* announceDirectory;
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

    // A revocation whose upstream sessions and key rotation are done; until then it stays pending
    // in the device file and every later revocation, and startup, finish it.
    const finishPendingRevocations = Effect.fn("N4Control.finishPendingRevocations")(function* (
      extra: ReadonlyArray<N4Revocation>,
    ) {
      const stored = yield* devices.pendingRevocations;
      const todo = [...new Map([...stored, ...extra].map((entry) => [entry.id, entry])).values()];
      if (todo.length === 0) return [];
      const failures: Array<N4ControlError> = [];
      const done: string[] = [];
      for (const revocation of todo) {
        const exit = yield* Effect.result(upstream.revokeSessions(revocation.fingerprint));
        if (exit._tag === "Success") done.push(revocation.id);
        else failures.push(exit.failure);
      }
      // Rotated whatever happened upstream: the revoked devices hold the current key.
      const rotated = yield* Effect.result(rotateDirectoryKey);
      if (rotated._tag === "Failure") failures.push(rotated.failure);
      else {
        for (const id of done) {
          const cleared = yield* Effect.result(devices.clearRevocation(id));
          if (cleared._tag === "Failure") failures.push(cleared.failure);
        }
      }
      return failures;
    });

    // These devices and every device they paired, transitively.
    const withDescendants = (
      roots: ReadonlyArray<string>,
      all: ReadonlyArray<{
        readonly id: string;
        readonly parentIds?: ReadonlyArray<string> | undefined;
      }>,
    ) => {
      const found = new Set(roots);
      for (let grew = true; grew;) {
        grew = false;
        for (const device of all) {
          if (!found.has(device.id) && device.parentIds?.some((parent) => found.has(parent))) {
            found.add(device.id);
            grew = true;
          }
        }
      }
      return found;
    };

    const revokeDevices = Effect.fn("N4Control.revokeDevices")(function* (
      targets: ReadonlyArray<N4Revocation>,
    ) {
      const failures: Array<N4ControlError> = [];
      const ids = new Set(targets.map((target) => target.id));
      // Stops authorizing them first, in memory, even if the file can't be written.
      const stored = yield* Effect.result(devices.revoke(targets));
      if (stored._tag === "Failure") failures.push(stored.failure);
      yield* closeSessions((id) => ids.has(id));
      // Codes they created, and requests they would complete, die with them.
      yield* Ref.update(
        pending,
        (codes) =>
          new Map([...codes].filter(([, code]) => !code.parentIds.some((id) => ids.has(id)))),
      );
      const waiting = (yield* SubscriptionRef.get(approvals)).pending;
      yield* Effect.forEach(
        waiting.filter((approval) => approval.code.parentIds.some((id) => ids.has(id))),
        (approval) => Deferred.succeed(approval.answer, { allow: false, parentIds: [] }),
        { discard: true },
      );
      failures.push(...(yield* finishPendingRevocations(targets)));
      return failures;
    });

    const revokeDevice = Effect.fn("N4Control.revokeDevice")(function* (deviceId: string) {
      const all = yield* devices.list;
      const pendingIds = (yield* devices.pendingRevocations).map((revocation) => revocation.id);
      if (!all.some((device) => device.id === deviceId) && !pendingIds.includes(deviceId)) {
        return yield* new N4DeviceNotFoundError({ deviceId });
      }
      const ids = withDescendants([deviceId], all);
      const targets = all
        .filter((device) => ids.has(device.id))
        .map((device) => ({
          id: device.id,
          fingerprint: deviceFingerprint(device.id, decodeKey(device.psk)),
        }));
      const failures = yield* revokeDevices(targets);
      if (failures.length > 0) {
        yield* Effect.logWarning("N4 device revocation is incomplete; it will be retried", {
          deviceId,
          failures,
        });
        return yield* failures[0]!;
      }
      yield* Effect.logInfo("N4 device revoked", { deviceId, descendants: ids.size - 1 });
      return yield* snapshot;
    });

    // The paired device an upstream session belongs to, by the fingerprint in its label.
    const callerDevice = Effect.fn("N4Control.callerDevice")(function* (
      callerSessionId: string | undefined,
    ) {
      if (callerSessionId === undefined) return [];
      const label = yield* upstream.sessionLabel(callerSessionId);
      const parsed = parseN4SessionLabel(Option.getOrUndefined(label));
      if (!parsed) return [];
      const device = (yield* devices.list).find(
        (candidate) =>
          deviceFingerprint(candidate.id, decodeKey(candidate.psk)) === parsed.fingerprint,
      );
      // A device session whose device is gone (revoked, or pairing undone) may not pair others.
      if (!device) return yield* new N4DeviceNotFoundError({ deviceId: parsed.fingerprint });
      return [device.id];
    });

    const setRemotePaused = Effect.fn("N4Control.setRemotePaused")(function* (paused: boolean) {
      yield* devices.setRemotePaused(paused);
      if (paused) {
        yield* closeSessions(() => true);
        yield* Ref.set(pending, new Map());
        const waiting = (yield* SubscriptionRef.get(approvals)).pending;
        yield* Effect.forEach(
          waiting,
          (approval) => Deferred.succeed(approval.answer, { allow: false, parentIds: [] }),
          { discard: true },
        );
      }
      yield* Effect.logInfo(paused ? "N4 remote access paused" : "N4 remote access resumed");
      yield* announceDirectory;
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
          if (Option.isNone(ready)) return Effect.succeed(false);
          const { urls, status } = ready.value;
          return Effect.gen(function* () {
            const all = [...urls, ...(yield* Ref.get(localUrls))];
            if (all.length === 0) return false;
            const announced = yield* meet.announce({ kind: "pairing", secret }, all, PAIRING_TTL);
            return announced && status === "ready" && urls.length > 0;
          });
        }),
      );

    const createPairingCode = Effect.fn("N4Control.createPairingCode")(function* (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
      callerSessionId?: string,
    ) {
      if (yield* devices.remotePaused) return yield* new N4RemotePausedError({});
      const parentIds = yield* callerDevice(callerSessionId);
      const secret = randomBytes(PAIRING_SECRET_LEN);
      const expiresAt = DateTime.addDuration(yield* DateTime.now, PAIRING_TTL);
      const codes = yield* livePending;
      // Only the newest few codes stay valid, so a forgotten dialog does not leave many open.
      const kept = [...codes].slice(-(MAX_PENDING_CODES - 1));
      yield* Ref.set(
        pending,
        new Map([
          ...kept,
          [
            pairingLookupId(secret),
            { secret, expiresAt, scopes: pairedDeviceScopes(scopes), parentIds },
          ],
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

    // Paused, or a device that made or allowed the code was revoked meanwhile.
    const pairingBlocked = Effect.fn("N4Control.pairingBlocked")(function* (
      parentIds: ReadonlyArray<string>,
    ) {
      if (yield* devices.remotePaused) return "paused" as const;
      const present = new Set((yield* devices.list).map((device) => device.id));
      return parentIds.every((id) => present.has(id)) ? undefined : ("parentRevoked" as const);
    });

    const refuseBlocked = Effect.fn("N4Control.refuseBlocked")(function* (
      context: PairingContext,
      reason: "paused" | "parentRevoked",
    ) {
      context.refuse(encodeJson({ refused: "declined" satisfies PairingRefusal }));
      yield* Effect.logWarning("N4 pairing refused", { reason });
      return "failed" as const;
    });

    const completePairing = Effect.fn("N4Control.completePairing")(function* (
      code: PendingCode,
      answer: PairingAnswer,
      request: PairingRequest,
      context: PairingContext,
    ) {
      const parentIds = [...new Set([...code.parentIds, ...answer.parentIds])];
      const blockedEarly = yield* pairingBlocked(parentIds);
      if (blockedEarly) return yield* refuseBlocked(context, blockedEarly);
      const deviceId = SecureRandom.uuidV4Unsafe();
      const psk = randomBytes(DEVICE_PSK_LEN);
      const fingerprint = deviceFingerprint(deviceId, psk);
      const issued = yield* upstream.issueCredential({
        label: n4SessionLabel(request.name, fingerprint),
        scopes: code.scopes,
      });
      // Anything short of a confirmed pairing takes back the credential and whatever session the
      // device may already have made from it, and revokes the device like any other.
      const undo = Effect.gen(function* () {
        const revokedCredential = yield* Effect.result(upstream.revokeCredential(issued.id));
        const failures = yield* revokeDevices([{ id: deviceId, fingerprint }]);
        if (revokedCredential._tag === "Failure" || failures.length > 0) {
          yield* Effect.logWarning("N4 failed pairing was not fully undone; it will be retried", {
            deviceId,
            failures,
          });
        }
      });
      return yield* Effect.gen(function* () {
        const blocked = yield* pairingBlocked(parentIds);
        if (blocked) return yield* refuseBlocked(context, blocked);
        yield* devices.add({
          id: deviceId,
          name: request.name,
          psk: encodeKey(psk),
          pairedAt: DateTime.formatIso(yield* DateTime.now),
          ...(parentIds.length > 0 ? { parentIds } : {}),
        });
        // Checked again now that the device is stored, so a revocation or pause racing the add
        // can't leave it behind.
        const blockedLate = yield* pairingBlocked(parentIds);
        if (blockedLate) return yield* refuseBlocked(context, blockedLate);
        const response: PairingResponse = {
          deviceId,
          serverName: yield* upstream.serverName,
          psk: bytesToHex(psk),
          directoryKey: bytesToHex(yield* Ref.get(directoryKey)),
          credential: issued.credential,
        };
        // Stored first, so the device can connect as soon as it confirms. Without its
        // confirmation, nobody is meant to hold these keys: undo the pairing.
        const confirmed = yield* Effect.promise(() =>
          context.deliver(encodeJson(response)).catch(() => false),
        );
        if (!confirmed) {
          yield* Effect.logWarning("N4 device did not confirm pairing; forgotten", { deviceId });
          return "failed" as const;
        }
        yield* Effect.logInfo("N4 device paired", { deviceId, fingerprint, parentIds });
        return "paired" as const;
      }).pipe(
        Effect.onExit((exit) =>
          exit._tag === "Success" && exit.value === "paired" ? Effect.void : undo,
        ),
      );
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
      callerSessionId?: string,
    ) {
      const find = Effect.map(SubscriptionRef.get(approvals), (state) =>
        state.pending.find((candidate) => candidate.request.id === requestId),
      );
      if (!(yield* find)) return yield* new N4PairingRequestNotFoundError({ requestId });
      const parentIds = allow ? yield* callerDevice(callerSessionId) : [];
      const approval = yield* find;
      if (!approval) return yield* new N4PairingRequestNotFoundError({ requestId });
      yield* Deferred.succeed(approval.answer, { allow, parentIds });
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
        code,
        request: {
          id: SecureRandom.uuidV4Unsafe(),
          codeId,
          deviceName: request.name,
          code: context.code,
          expiresAt: DateTime.formatIso(
            DateTime.addDuration(yield* DateTime.now, PAIRING_APPROVAL_TIMEOUT),
          ),
        },
        answer: yield* Deferred.make<PairingAnswer>(),
        outcome: yield* Deferred.make<N4PairingOutcome>(),
      };
      yield* SubscriptionRef.update(approvals, (state) => ({
        ...state,
        version: state.version + 1,
        pending: [...state.pending, approval],
      }));
      yield* Effect.logInfo("N4 pairing waits for approval", { requestId: approval.request.id });
      let allowed: PairingAnswer = { allow: false, parentIds: [] };
      const answer = yield* Deferred.await(approval.answer).pipe(
        Effect.map((given): "allowed" | PairingRefusal => {
          allowed = given;
          return given.allow ? "allowed" : "declined";
        }),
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
        return yield* completePairing(code, allowed, request, context);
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

    // Revocations a crash or an upstream failure left unfinished.
    if ((yield* devices.pendingRevocations).length > 0) {
      yield* finishPendingRevocations([]).pipe(
        Effect.flatMap((failures) =>
          failures.length === 0
            ? Effect.logInfo("N4 finished pending device revocations")
            : Effect.logWarning("N4 pending device revocations still incomplete", { failures }),
        ),
        Effect.forkIn(scope),
      );
    }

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
        yield* announceDirectory;
      }),
      setLocalUrls: Effect.fn("N4Control.setLocalUrls")(function* (urls: ReadonlyArray<string>) {
        const previous = yield* Ref.getAndSet(localUrls, urls);
        if (previous.join("\n") === urls.join("\n")) return;
        yield* Effect.logInfo("N4 gateway local addresses", { urls });
        yield* announceDirectory;
      }),
    });
  }),
);
