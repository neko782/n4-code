import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export class N4SecretsError extends Schema.TaggedError<N4SecretsError>()("N4SecretsError", {
  secret: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to access the N4 secret ${this.secret}.`;
  }
}

interface SecretStoreLike<E> {
  readonly get: (name: string) => Effect.Effect<Option.Option<Uint8Array>, E>;
  readonly set: (name: string, value: Uint8Array) => Effect.Effect<void, E>;
  readonly getOrCreateRandom: (name: string, bytes: number) => Effect.Effect<Uint8Array, E>;
}

/** The server's secret store, as N4 uses it. The server hook adapts its `ServerSecretStore`. */
export class N4Secrets extends Context.Service<N4Secrets, SecretStoreLike<N4SecretsError>>()(
  "@t3tools/n4-gateway/server/devices/N4Secrets",
) {}

export const fromSecretStore = <E>(store: SecretStoreLike<E>): N4Secrets["Service"] => {
  const wrap = (secret: string) => (cause: E) => new N4SecretsError({ secret, cause });
  return N4Secrets.of({
    get: Effect.fn("N4Secrets.get")(function* (name: string) {
      return yield* store.get(name).pipe(Effect.mapError(wrap(name)));
    }),
    set: Effect.fn("N4Secrets.set")(function* (name: string, value: Uint8Array) {
      yield* store.set(name, value).pipe(Effect.mapError(wrap(name)));
    }),
    getOrCreateRandom: Effect.fn("N4Secrets.getOrCreateRandom")(function* (
      name: string,
      bytes: number,
    ) {
      return yield* store.getOrCreateRandom(name, bytes).pipe(Effect.mapError(wrap(name)));
    }),
  });
};

const DEVICES_SECRET = "n4-devices";

export const N4Device = Schema.Struct({
  /** Random UUID, also the device's TLS PSK identity. */
  id: Schema.String,
  name: Schema.String,
  /** Per-device TLS PSK, base64url. Sent to the device once, inside the pairing connection. */
  psk: Schema.String,
  pairedAt: Schema.String,
  lastSeenAt: Schema.optional(Schema.String),
  /**
   * The paired devices whose sessions created or allowed this device's pairing code. Revoking
   * any of them revokes this device too.
   */
  parentIds: Schema.optional(Schema.Array(Schema.String)),
});
export type N4Device = typeof N4Device.Type;

/** A revoked device whose upstream sessions may still exist, kept until they are revoked. */
export const N4Revocation = Schema.Struct({ id: Schema.String, fingerprint: Schema.String });
export type N4Revocation = typeof N4Revocation.Type;

const DeviceFile = Schema.Struct({
  version: Schema.Literal(2),
  remotePaused: Schema.Boolean,
  devices: Schema.Array(N4Device),
  revoked: Schema.optional(Schema.Array(N4Revocation)),
});
type DeviceFile = typeof DeviceFile.Type;

const DeviceFileJson = Schema.fromJsonString(DeviceFile);
const decodeDeviceFile = Schema.decodeUnknownEffect(DeviceFileJson);
const encodeDeviceFile = Schema.encodeEffect(DeviceFileJson);
const EMPTY: DeviceFile = { version: 2, remotePaused: false, devices: [] };
// Version 1 paired devices by X448 key for the old Noise gateway; they must pair again.
const isLegacyFile = (json: string) => {
  try {
    const parsed: unknown = JSON.parse(json);
    return (
      typeof parsed === "object" && parsed !== null && "version" in parsed && parsed.version === 1
    );
  } catch {
    return false;
  }
};

export class N4DeviceStoreError extends Schema.TaggedError<N4DeviceStoreError>()(
  "N4DeviceStoreError",
  { operation: Schema.Literals(["read", "write"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to ${this.operation} the N4 device list.`;
  }
}

export const encodeKey = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
export const decodeKey = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, "base64url"));

export class N4Devices extends Context.Service<
  N4Devices,
  {
    /** The PSK for an allowed device id, or none when unknown or remote access is paused. */
    readonly authorize: (deviceId: string) => Effect.Effect<Option.Option<Uint8Array>>;
    readonly markSeen: (deviceId: string) => Effect.Effect<void, N4DeviceStoreError>;
    readonly add: (device: N4Device) => Effect.Effect<void, N4DeviceStoreError>;
    /** False when no device has that id. */
    readonly rename: (deviceId: string, name: string) => Effect.Effect<boolean, N4DeviceStoreError>;
    /** The removed device, if one had that id. */
    readonly remove: (
      deviceId: string,
    ) => Effect.Effect<Option.Option<N4Device>, N4DeviceStoreError>;
    /**
     * Stops authorizing these devices at once, even when saving fails, then forgets them and
     * records each as a pending revocation until `clearRevocation`.
     */
    readonly revoke: (
      revocations: ReadonlyArray<N4Revocation>,
    ) => Effect.Effect<void, N4DeviceStoreError>;
    /** Revoked devices whose upstream sessions are not known to be revoked yet. */
    readonly pendingRevocations: Effect.Effect<ReadonlyArray<N4Revocation>>;
    readonly clearRevocation: (deviceId: string) => Effect.Effect<void, N4DeviceStoreError>;
    readonly setRemotePaused: (paused: boolean) => Effect.Effect<void, N4DeviceStoreError>;
    readonly list: Effect.Effect<ReadonlyArray<N4Device>>;
    readonly remotePaused: Effect.Effect<boolean>;
  }
>()("@t3tools/n4-gateway/server/devices/N4Devices") {}

export const layerDevices = Layer.effect(
  N4Devices,
  Effect.gen(function* () {
    const secrets = yield* N4Secrets;
    const stored = yield* secrets.get(DEVICES_SECRET).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(EMPTY),
          onSome: (bytes) => {
            const json = new TextDecoder().decode(bytes);
            if (!isLegacyFile(json)) return decodeDeviceFile(json);
            return Effect.logWarning(
              "N4 devices paired before the TLS gateway must pair again",
            ).pipe(Effect.as(EMPTY));
          },
        }),
      ),
      Effect.mapError((cause) => new N4DeviceStoreError({ operation: "read", cause })),
    );
    const state = yield* Ref.make<DeviceFile>(stored);
    // Revoked in this process. Checked before the file, so a revocation holds even if saving it
    // failed; device ids are random and never reused.
    const denied = yield* Ref.make<ReadonlySet<string>>(new Set());
    const writeLock = yield* Semaphore.make(1);

    const update = (change: (file: DeviceFile) => DeviceFile) =>
      writeLock.withPermits(1)(
        Effect.gen(function* () {
          const next = change(yield* Ref.get(state));
          yield* encodeDeviceFile(next).pipe(
            Effect.flatMap((json) => secrets.set(DEVICES_SECRET, new TextEncoder().encode(json))),
            Effect.mapError((cause) => new N4DeviceStoreError({ operation: "write", cause })),
          );
          yield* Ref.set(state, next);
        }),
      );

    const authorize = Effect.fn("N4Devices.authorize")(function* (deviceId: string) {
      const file = yield* Ref.get(state);
      if (file.remotePaused || (yield* Ref.get(denied)).has(deviceId)) return Option.none();
      const device = file.devices.find((candidate) => candidate.id === deviceId);
      return device ? Option.some(decodeKey(device.psk)) : Option.none();
    });

    const markSeen = Effect.fn("N4Devices.markSeen")(function* (deviceId: string) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* update((file) => ({
        ...file,
        devices: file.devices.map((device) =>
          device.id === deviceId ? { ...device, lastSeenAt: now } : device,
        ),
      }));
    });

    const add = Effect.fn("N4Devices.add")(function* (device: N4Device) {
      yield* update((file) => ({
        ...file,
        devices: [...file.devices.filter((existing) => existing.id !== device.id), device],
      }));
    });

    const rename = Effect.fn("N4Devices.rename")(function* (deviceId: string, name: string) {
      const found = (yield* Ref.get(state)).devices.some((device) => device.id === deviceId);
      if (!found) return false;
      yield* update((file) => ({
        ...file,
        devices: file.devices.map((device) =>
          device.id === deviceId ? { ...device, name } : device,
        ),
      }));
      return true;
    });

    const remove = Effect.fn("N4Devices.remove")(function* (deviceId: string) {
      const device = (yield* Ref.get(state)).devices.find((candidate) => candidate.id === deviceId);
      if (!device) return Option.none<N4Device>();
      yield* update((file) => ({
        ...file,
        devices: file.devices.filter((candidate) => candidate.id !== deviceId),
      }));
      return Option.some(device);
    });

    const revoke = Effect.fn("N4Devices.revoke")(function* (
      revocations: ReadonlyArray<N4Revocation>,
    ) {
      const ids = new Set(revocations.map((revocation) => revocation.id));
      yield* Ref.update(denied, (current) => new Set([...current, ...ids]));
      yield* update((file) => ({
        ...file,
        devices: file.devices.filter((device) => !ids.has(device.id)),
        revoked: [
          ...(file.revoked ?? []).filter((revocation) => !ids.has(revocation.id)),
          ...revocations,
        ],
      }));
    });

    const clearRevocation = Effect.fn("N4Devices.clearRevocation")(function* (deviceId: string) {
      if (!(yield* Ref.get(state)).revoked?.some((revocation) => revocation.id === deviceId)) {
        return;
      }
      yield* update((file) => ({
        ...file,
        revoked: (file.revoked ?? []).filter((revocation) => revocation.id !== deviceId),
      }));
    });

    const setRemotePaused = Effect.fn("N4Devices.setRemotePaused")(function* (paused: boolean) {
      yield* update((file) => ({ ...file, remotePaused: paused }));
    });

    return N4Devices.of({
      authorize,
      markSeen,
      add,
      rename,
      remove,
      revoke,
      pendingRevocations: Effect.map(Ref.get(state), (file) => file.revoked ?? []),
      clearRevocation,
      setRemotePaused,
      list: Effect.map(Ref.get(state), (file) => file.devices),
      remotePaused: Effect.map(Ref.get(state), (file) => file.remotePaused),
    });
  }),
);
