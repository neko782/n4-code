import type { AuthEnvironmentScope } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { randomBytes } from "@noble/hashes/utils.js";

import type { N4DevicesSnapshot, N4PairingCode } from "../api.ts";
import { discoveryLookupId, type DiscoverySecret } from "../discovery.ts";
import type { PendingPairing, RunningGateway } from "../node/gateway.ts";
import {
  bytesToHex,
  decodeJson,
  encodeJson,
  encodePairingCode,
  hexToBytes,
  keyFingerprint,
  n4SessionLabel,
  PAIRING_SECRET_LEN,
  pairingLookupId,
  pairingPsk,
  parsePairingRequest,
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
const MAX_PENDING_CODES = 8;
const DIRECTORY_KEY_SECRET = "n4-directory";
const DEVICE_PSK_LEN = 32;
// No heartbeats: a record outlives a week of silence, and a running server rewrites it weekly.
const DIRECTORY_TTL = Duration.days(30);
const DIRECTORY_REFRESH = Duration.days(7);

/** The upstream server's auth, as N4 pairing and revocation use it. The server hook adapts it. */
export class N4UpstreamAuth extends Context.Service<
  N4UpstreamAuth,
  {
    readonly serverName: Effect.Effect<string>;
    /** A one-time upstream pairing credential the device redeems through the tunnel. */
    readonly issueCredential: (input: {
      readonly label: string;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    }) => Effect.Effect<string, N4UpstreamAuthError>;
    /** Revokes the upstream sessions whose client label names this device key. */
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

export type N4ControlError =
  | N4DeviceStoreError
  | N4DeviceNotFoundError
  | N4UpstreamAuthError
  | N4RemotePausedError
  | N4SecretsError;

interface PendingCode {
  readonly secret: Uint8Array;
  readonly expiresAt: DateTime.Utc;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export class N4Control extends Context.Service<
  N4Control,
  {
    readonly snapshot: Effect.Effect<N4DevicesSnapshot>;
    readonly renameDevice: (
      deviceId: string,
      name: string,
    ) => Effect.Effect<N4DevicesSnapshot, N4ControlError>;
    /** Forgets the device, drops its live sessions and revokes its upstream sessions. */
    readonly revokeDevice: (deviceId: string) => Effect.Effect<N4DevicesSnapshot, N4ControlError>;
    /** Pausing closes every live session; paired devices stay paired. */
    readonly setRemotePaused: (paused: boolean) => Effect.Effect<N4DevicesSnapshot, N4ControlError>;
    /** A single-use code; the paired device gets the caller's scopes. */
    readonly createPairingCode: (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
    ) => Effect.Effect<N4PairingCode, N4ControlError>;
    /** The gateway's view of a pending code, consumed by the first device that proves it. */
    readonly pairingFor: (lookupId: string) => Effect.Effect<Option.Option<PendingPairing>>;
    /** The secret a LAN discovery lookup names: a pending code or the directory key. */
    readonly discoverySecretFor: (
      lookupId: string,
    ) => Effect.Effect<Option.Option<DiscoverySecret>>;
    readonly attachGateway: (gateway: Option.Option<RunningGateway>) => Effect.Effect<void>;
    /** Where devices outside the LAN reach the gateway now, as the tunnel or config says. */
    readonly setPublicUrls: (urls: ReadonlyArray<string>) => Effect.Effect<void>;
  }
>()("@t3tools/n4-gateway/server/control/N4Control") {}

export const layerControl = Layer.effect(
  N4Control,
  Effect.gen(function* () {
    const devices = yield* N4Devices;
    const secrets = yield* N4Secrets;
    const directoryKey = yield* secrets.getOrCreateRandom(DIRECTORY_KEY_SECRET, 32);
    const upstream = yield* N4UpstreamAuth;
    const gateway = yield* Ref.make(Option.none<RunningGateway>());
    const pending = yield* Ref.make(new Map<string, PendingCode>());
    const meet = yield* N4Meet;
    const publicUrls = yield* Ref.make<ReadonlyArray<string>>([]);
    const scope = yield* Effect.scope;
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const directorySubject: DiscoverySecret = { kind: "directory", secret: directoryKey };

    // Paused or unreachable servers withdraw their record, so lookups stop pointing anywhere.
    const announceDirectory = Effect.gen(function* () {
      const urls = (yield* devices.remotePaused) ? [] : yield* Ref.get(publicUrls);
      yield* meet.announce(directorySubject, urls, DIRECTORY_TTL);
    });
    if (meet.enabled) {
      yield* Effect.gen(function* () {
        if ((yield* Ref.get(publicUrls)).length > 0) yield* announceDirectory;
      }).pipe(
        Effect.delay(DIRECTORY_REFRESH),
        Effect.repeat(Schedule.forever),
        Effect.forkIn(scope),
      );
    }

    const snapshot = Effect.gen(function* () {
      const running = yield* Ref.get(gateway);
      const online = new Set(
        Option.match(running, {
          onNone: () => [],
          onSome: (live) => live.connectedKeys().map(encodeKey),
        }),
      );
      return {
        remotePaused: yield* devices.remotePaused,
        publicUrls: yield* Ref.get(publicUrls),
        gatewayPort: Option.match(running, { onNone: () => null, onSome: (live) => live.port }),
        devices: (yield* devices.list).map((device) => ({
          id: device.id,
          name: device.name,
          fingerprint: keyFingerprint(decodeKey(device.publicKey)),
          pairedAt: device.pairedAt,
          lastSeenAt: device.lastSeenAt ?? null,
          online: online.has(device.publicKey),
        })),
      } satisfies N4DevicesSnapshot;
    });

    const closeSessions = (match: (key: Uint8Array) => boolean) =>
      Ref.get(gateway).pipe(
        Effect.map(Option.match({ onNone: () => 0, onSome: (live) => live.closeSessions(match) })),
      );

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
      const publicKey = removed.value.publicKey;
      yield* closeSessions((key) => encodeKey(key) === publicKey);
      yield* upstream.revokeSessions(keyFingerprint(decodeKey(publicKey)));
      yield* Effect.logInfo("N4 device revoked", { deviceId });
      return yield* snapshot;
    });

    const setRemotePaused = Effect.fn("N4Control.setRemotePaused")(function* (paused: boolean) {
      yield* devices.setRemotePaused(paused);
      if (paused) {
        yield* closeSessions(() => true);
        yield* Ref.set(pending, new Map());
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
        new Map([...kept, [pairingLookupId(secret), { secret, expiresAt, scopes }]]),
      );
      const urls = yield* Ref.get(publicUrls);
      if (urls.length > 0) {
        yield* Effect.forkIn(meet.announce({ kind: "pairing", secret }, urls, PAIRING_TTL), scope);
      }
      return { code: encodePairingCode(secret), expiresAt: DateTime.formatIso(expiresAt) };
    });

    const completePairing = Effect.fn("N4Control.completePairing")(function* (
      code: PendingCode,
      requestBytes: Uint8Array,
    ) {
      const request = yield* Effect.try({
        try: () => parsePairingRequest(decodeJson(requestBytes)),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (!request) return Option.none<Uint8Array>();
      const publicKey = hexToBytes(request.publicKey);
      const fingerprint = keyFingerprint(publicKey);
      const deviceId = SecureRandom.uuidV4Unsafe();
      const psk = randomBytes(DEVICE_PSK_LEN);
      const credential = yield* upstream.issueCredential({
        label: n4SessionLabel(request.name, fingerprint),
        scopes: code.scopes,
      });
      yield* devices.add({
        id: deviceId,
        name: request.name,
        publicKey: encodeKey(publicKey),
        psk: encodeKey(psk),
        pairedAt: DateTime.formatIso(yield* DateTime.now),
      });
      const live = yield* Ref.get(gateway);
      const response: PairingResponse = {
        deviceId,
        serverName: yield* upstream.serverName,
        serverPublicKey: bytesToHex(
          Option.match(live, { onNone: () => new Uint8Array(), onSome: (g) => g.publicKey }),
        ),
        psk: bytesToHex(psk),
        directoryKey: bytesToHex(directoryKey),
        credential,
      };
      yield* Effect.logInfo("N4 device paired", { deviceId, fingerprint });
      return Option.some(encodeJson(response));
    });

    const pairingFor = Effect.fn("N4Control.pairingFor")(function* (lookupId: string) {
      if (yield* devices.remotePaused) return Option.none<PendingPairing>();
      const code = (yield* livePending).get(lookupId);
      if (!code) return Option.none<PendingPairing>();
      return Option.some<PendingPairing>({
        psk: pairingPsk(code.secret),
        handle: async (request) => {
          // Single use: the first device that proves the code spends it, success or not.
          const spent = await run(
            Ref.modify(pending, (codes) => {
              const next = new Map(codes);
              return [next.delete(lookupId), next] as const;
            }),
          );
          if (!spent) return undefined;
          const reply = await run(
            completePairing(code, request).pipe(
              Effect.tapError((error) => Effect.logWarning("N4 pairing failed", { error })),
              Effect.orElseSucceed(() => Option.none<Uint8Array>()),
            ),
          );
          return Option.getOrUndefined(reply);
        },
      });
    });

    const directoryLookup = discoveryLookupId({ kind: "directory", secret: directoryKey });

    const discoverySecretFor = Effect.fn("N4Control.discoverySecretFor")(function* (
      lookupId: string,
    ) {
      if (yield* devices.remotePaused) return Option.none<DiscoverySecret>();
      if (lookupId === directoryLookup) {
        return Option.some<DiscoverySecret>({ kind: "directory", secret: directoryKey });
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
      pairingFor,
      attachGateway: Effect.fn("N4Control.attachGateway")(function* (
        running: Option.Option<RunningGateway>,
      ) {
        yield* Ref.set(gateway, running);
      }),
      setPublicUrls: Effect.fn("N4Control.setPublicUrls")(function* (urls: ReadonlyArray<string>) {
        const previous = yield* Ref.getAndSet(publicUrls, urls);
        if (previous.join("\n") === urls.join("\n")) return;
        yield* Effect.logInfo("N4 gateway reachable at", { urls });
        yield* Effect.forkIn(announceDirectory, scope);
      }),
    });
  }),
);
