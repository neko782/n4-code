// @effect-diagnostics nodeBuiltinImport:off - The device name comes from the OS hostname.
import * as NodeOS from "node:os";

import type { N4PairServerInput, N4PairServerResult } from "@t3tools/n4-gateway/desktop";
import {
  decodePairingCode,
  deviceFingerprint,
  HandshakeFailedError,
  hexToBytes,
  PairingRefusedError,
  RemoteAddressError,
  type PairedRemote,
  type SavedRemote,
} from "@t3tools/n4-gateway";
import { meetLocator } from "@t3tools/n4-gateway/meet";
import { pairRemote, startRemoteProxy } from "@t3tools/n4-gateway/node";
import { N4_BRAND } from "@t3tools/n4-build";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopN4Updates from "./updates.ts";

const SavedRemoteSchema = Schema.Struct({
  deviceId: Schema.String,
  serverName: Schema.String,
  psk: Schema.String,
  directoryKey: Schema.String,
  gatewayUrl: Schema.String,
  port: Schema.Number,
});

const RemotesDocument = Schema.Struct({
  version: Schema.Literal(2),
  remotes: Schema.Array(SavedRemoteSchema),
});
type RemotesDocument = typeof RemotesDocument.Type;
const EMPTY: RemotesDocument = { version: 2, remotes: [] };
const RemotesDocumentJson = Schema.fromJsonString(RemotesDocument);
const decodeDocument = Schema.decodeUnknownEffect(RemotesDocumentJson);
const encodeDocument = Schema.encodeEffect(RemotesDocumentJson);
// Saved by the Noise gateway, whose keys no TLS server accepts.
const isLegacyDocument = Schema.is(
  Schema.fromJsonString(Schema.Struct({ identitySecret: Schema.String })),
);

export class DesktopN4RemotesError extends Schema.TaggedError<DesktopN4RemotesError>()(
  "DesktopN4RemotesError",
  {
    operation: Schema.Literals(["read", "write", "start-proxy"]),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `N4 remote servers failed during ${this.operation}.`;
  }
}

class DesktopN4PairingError extends Schema.TaggedError<DesktopN4PairingError>()(
  "DesktopN4PairingError",
  {
    reason: Schema.Literals([
      "not-found",
      "bad-address",
      "rejected",
      "unreachable",
      "declined",
      "timeout",
    ]),
    cause: Schema.Defect(),
  },
) {}

const failureReason = (cause: unknown) =>
  cause instanceof RemoteAddressError
    ? cause.kind
    : cause instanceof PairingRefusedError
      ? cause.reason
      : cause instanceof HandshakeFailedError
        ? "rejected"
        : "unreachable";

export class DesktopN4Remotes extends Context.Service<
  DesktopN4Remotes,
  {
    /** Opens the loopback proxy of every saved server, so saved environments reconnect. */
    readonly startSaved: Effect.Effect<void>;
    readonly pair: (
      input: N4PairServerInput,
      onConfirmationCode?: (code: string) => void,
    ) => Effect.Effect<N4PairServerResult>;
    readonly forget: (httpBaseUrl: string) => Effect.Effect<void, DesktopN4RemotesError>;
    /** This desktop's fingerprint on the server behind a saved proxy, as that server lists it. */
    readonly identityFingerprint: (httpBaseUrl: string) => Effect.Effect<string | null>;
  }
>()("@t3tools/desktop/n4/DesktopN4Remotes") {}

const make = Effect.gen(function* () {
  // After the LAN, devices ask the n4-meet directory where a server moved.
  const lookup = meetLocator(
    yield* Config.String("N4_MEET_URL").pipe(Config.withDefault(N4_BRAND.meetUrl)),
  );
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const documentPath = environment.path.join(environment.stateDir, "n4-remotes.bin");
  const lock = yield* Semaphore.make(1);
  const runFork = Effect.runForkWith(yield* Effect.context());
  const proxies = new Map<number, { readonly close: () => Promise<void> }>();

  const read: Effect.Effect<RemotesDocument, DesktopN4RemotesError> = Effect.gen(function* () {
    if (!(yield* fileSystem.exists(documentPath))) return EMPTY;
    const sealed = yield* Effect.fromResult(
      Base64.decode((yield* fileSystem.readFileString(documentPath)).trim()),
    );
    const json = yield* safeStorage.decryptString(sealed);
    if (isLegacyDocument(json)) {
      yield* Effect.logWarning("N4 servers paired before the TLS gateway must be paired again");
      return EMPTY;
    }
    return yield* decodeDocument(json);
  }).pipe(Effect.mapError((cause) => new DesktopN4RemotesError({ operation: "read", cause })));

  const write = Effect.fn("DesktopN4Remotes.write")(
    function* (document: RemotesDocument) {
      const sealed = yield* safeStorage.encryptString(yield* encodeDocument(document));
      yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
      const temporary = `${documentPath}.tmp`;
      yield* fileSystem.writeFileString(temporary, Base64.encode(sealed), { mode: 0o600 });
      yield* fileSystem.rename(temporary, documentPath);
    },
    Effect.mapError((cause) => new DesktopN4RemotesError({ operation: "write", cause })),
  );

  const update = (change: (document: RemotesDocument) => RemotesDocument) =>
    lock.withPermits(1)(read.pipe(Effect.map(change), Effect.tap(write)));

  const remember = (deviceId: string, change: Partial<SavedRemote>) =>
    runFork(
      update((document) => ({
        ...document,
        remotes: document.remotes.map((remote) =>
          remote.deviceId === deviceId ? { ...remote, ...change } : remote,
        ),
      })).pipe(Effect.ignore({ log: true })),
    );

  const startProxy = Effect.fn("DesktopN4Remotes.startProxy")(function* (remote: SavedRemote) {
    const running = yield* Effect.tryPromise({
      try: () =>
        startRemoteProxy({
          remote,
          onMoved: (gatewayUrl) => remember(remote.deviceId, { gatewayUrl }),
          onDirectoryKey: (directoryKey) => remember(remote.deviceId, { directoryKey }),
          lookup,
        }),
      catch: (cause) => new DesktopN4RemotesError({ operation: "start-proxy", cause }),
    });
    proxies.set(running.port, running);
    return running;
  });

  const closeProxy = (port: number) =>
    Effect.promise(async () => {
      const running = proxies.get(port);
      proxies.delete(port);
      await running?.close();
    });

  yield* Effect.addFinalizer(() =>
    Effect.forEach([...proxies.keys()], closeProxy, { discard: true }),
  );

  const startSaved = Effect.gen(function* () {
    if (!(yield* fileSystem.exists(documentPath))) return;
    const document = yield* read;
    yield* Effect.forEach(
      document.remotes.filter((remote) => !proxies.has(remote.port)),
      (remote) => startProxy(remote).pipe(Effect.ignore({ log: true })),
      { discard: true },
    );
  }).pipe(Effect.ignore({ log: true }), Effect.withSpan("DesktopN4Remotes.startSaved"));

  const unsave = (remote: SavedRemote) =>
    closeProxy(remote.port).pipe(
      Effect.andThen(
        update((document) => ({
          ...document,
          remotes: document.remotes.filter((saved) => saved.deviceId !== remote.deviceId),
        })),
      ),
    );

  const pair = Effect.fn("DesktopN4Remotes.pair")(
    function* (input: N4PairServerInput, onConfirmationCode?: (code: string) => void) {
      if (decodePairingCode(input.code) === undefined) {
        return { type: "failed", reason: "invalid-code" } as const;
      }
      if (!(yield* safeStorage.isEncryptionAvailable.pipe(Effect.orElseSucceed(() => false)))) {
        return { type: "failed", reason: "no-secure-storage" } as const;
      }
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      let saved: { readonly remote: SavedRemote; readonly origin: string } | undefined;
      // Saved before the device confirms, so the server never counts a device that kept nothing.
      const save = ({ response, gatewayUrl }: PairedRemote) =>
        run(
          Effect.gen(function* () {
            const draft: SavedRemote = {
              deviceId: response.deviceId,
              serverName: response.serverName,
              psk: response.psk,
              directoryKey: response.directoryKey,
              gatewayUrl,
              port: 0,
            };
            const running = yield* startProxy(draft);
            const remote = { ...draft, port: running.port };
            yield* update((current) => ({
              ...current,
              remotes: [...current.remotes, remote],
            })).pipe(Effect.tapError(() => closeProxy(running.port)));
            saved = { remote, origin: running.origin };
          }),
        );
      const discard = () =>
        saved === undefined
          ? Promise.resolve()
          : run(unsave(saved.remote).pipe(Effect.ignore({ log: true })));
      const paired = yield* Effect.tryPromise({
        try: () =>
          pairRemote({
            code: input.code,
            address: input.address,
            name: NodeOS.hostname(),
            lookup,
            onConfirmationCode,
            save,
            discard,
          }),
        catch: (cause) => new DesktopN4PairingError({ reason: failureReason(cause), cause }),
      }).pipe(Effect.result);
      if (paired._tag === "Failure") {
        yield* Effect.logWarning("N4 pairing failed", paired.failure);
        return { type: "failed", reason: paired.failure.reason } as const;
      }
      const { response } = paired.success;
      const running = saved!;
      // A server hands every device the same directory key, so it names the server re-paired.
      yield* update((current) => ({
        ...current,
        remotes: current.remotes.filter(
          (remote) =>
            remote.directoryKey !== response.directoryKey || remote.deviceId === response.deviceId,
        ),
      }));
      return {
        type: "paired",
        httpBaseUrl: running.origin,
        credential: response.credential,
        serverName: response.serverName,
      } as const;
    },
    Effect.catch((error) =>
      Effect.logWarning("N4 pairing failed", error).pipe(
        Effect.as({ type: "failed", reason: "unreachable" } as const),
      ),
    ),
  );

  const forget = Effect.fn("DesktopN4Remotes.forget")(function* (httpBaseUrl: string) {
    const port = Number(new URL(httpBaseUrl).port);
    if (!(yield* fileSystem.exists(documentPath).pipe(Effect.orElseSucceed(() => false)))) return;
    yield* closeProxy(port);
    yield* update((document) => ({
      ...document,
      remotes: document.remotes.filter((remote) => remote.port !== port),
    }));
  });

  const identityFingerprint = Effect.fn("DesktopN4Remotes.identityFingerprint")(
    function* (httpBaseUrl: string) {
      if (!URL.canParse(httpBaseUrl)) return null;
      const port = Number(new URL(httpBaseUrl).port);
      const remote = (yield* read).remotes.find((saved) => saved.port === port);
      return remote ? deviceFingerprint(remote.deviceId, hexToBytes(remote.psk)) : null;
    },
    Effect.orElseSucceed(() => null),
  );

  return DesktopN4Remotes.of({ startSaved, pair, forget, identityFingerprint });
});

// The macOS update notice rides along so main.ts keeps a single N4 layer hook.
export const layer = Layer.merge(
  Layer.effect(DesktopN4Remotes, make),
  DesktopN4Updates.layerManualUpdateNotice,
);
