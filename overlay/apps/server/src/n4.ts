import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpBadRequestError } from "@t3tools/contracts/environmentConnectHttp";
import type { EnvironmentInternalError } from "@t3tools/contracts/environmentHttp";
import { isN4Build } from "@t3tools/n4-build";
import { parseN4SessionLabel } from "@t3tools/n4-gateway";
import { N4HttpApi } from "@t3tools/n4-gateway/api";
import * as N4Gateway from "@t3tools/n4-gateway/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as AuthHttp from "./auth/http.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerActivation from "./serverActivation.ts";

const PAIRING_CREDENTIAL_TTL = Duration.minutes(5);

const layerUpstreamAuth = Layer.effect(
  N4Gateway.N4UpstreamAuth,
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    return N4Gateway.N4UpstreamAuth.of({
      serverName: Effect.map(environment.getDescriptor, (descriptor) => descriptor.label),
      issueCredential: Effect.fn("N4UpstreamAuth.issueCredential")(function* (input) {
        const issued = yield* auth
          .createPairingLink({
            ttl: PAIRING_CREDENTIAL_TTL,
            label: input.label,
            scopes: input.scopes,
          })
          .pipe(
            Effect.mapError(
              (cause) => new N4Gateway.N4UpstreamAuthError({ operation: "issue", cause }),
            ),
          );
        return { id: issued.id, credential: issued.credential };
      }),
      revokeCredential: Effect.fn("N4UpstreamAuth.revokeCredential")(
        function* (id) {
          yield* auth.revokePairingLink(id);
        },
        Effect.mapError(
          (cause) => new N4Gateway.N4UpstreamAuthError({ operation: "revoke", cause }),
        ),
      ),
      sessionLabel: Effect.fn("N4UpstreamAuth.sessionLabel")(
        function* (sessionId) {
          const sessions = yield* auth.listSessions();
          const session = sessions.find((candidate) => candidate.sessionId === sessionId);
          return Option.fromNullishOr(session?.client.label);
        },
        Effect.mapError(
          (cause) => new N4Gateway.N4UpstreamAuthError({ operation: "lookup", cause }),
        ),
      ),
      revokeSessions: Effect.fn("N4UpstreamAuth.revokeSessions")(
        function* (fingerprint) {
          const sessions = yield* auth.listSessions();
          const matching = sessions.filter(
            (session) => parseN4SessionLabel(session.client.label)?.fingerprint === fingerprint,
          );
          yield* Effect.forEach(matching, (session) => auth.revokeSession(session.sessionId), {
            discard: true,
          });
          return matching.length;
        },
        Effect.mapError(
          (cause) => new N4Gateway.N4UpstreamAuthError({ operation: "revoke", cause }),
        ),
      ),
    });
  }),
);

// The tunnel reuses upstream's pinned, checksum-verified cloudflared, installing it on first use.
const layerCloudflared = Layer.effect(
  N4Gateway.N4Cloudflared,
  Effect.gen(function* () {
    const relayClient = yield* RelayClient.RelayClient;
    const env = yield* HostProcess.Environment;
    return N4Gateway.N4Cloudflared.of({
      executable: Effect.fn("N4Cloudflared.executable")(function* (onInstall) {
        const resolved = yield* relayClient.resolve;
        if (resolved.status === "available") {
          return Option.some({ path: resolved.executablePath, env });
        }
        if (resolved.status !== "missing") return Option.none();
        yield* Effect.logInfo("Installing cloudflared for the N4 tunnel");
        yield* onInstall;
        return yield* relayClient.install.pipe(
          Effect.map((installed) => Option.some({ path: installed.executablePath, env })),
          Effect.catch((error) =>
            Effect.logWarning("cloudflared install failed", { cause: error }).pipe(
              Effect.as(Option.none()),
            ),
          ),
        );
      }),
    });
  }),
);

const layerControl = N4Gateway.layerControl.pipe(
  Layer.provideMerge(N4Gateway.layerMeet),
  Layer.provideMerge(N4Gateway.layerDevices),
  Layer.provideMerge(
    Layer.effect(
      N4Gateway.N4Secrets,
      Effect.gen(function* () {
        return N4Gateway.fromSecretStore(yield* ServerSecretStore.ServerSecretStore);
      }),
    ),
  ),
  Layer.provide(layerUpstreamAuth),
  Layer.provide(ServerSecretStore.layer),
);

/** The public TLS gateway, parked until the server activates. Empty outside N4 builds. */
export const layerGateway = isN4Build()
  ? Layer.effectDiscard(ServerActivation.forkParked(N4Gateway.runGateway)).pipe(
      Layer.provide(layerControl),
      Layer.provide(layerCloudflared),
    )
  : Layer.empty;

const failControl = (
  error: N4Gateway.N4ControlError,
): Effect.Effect<never, EnvironmentHttpBadRequestError | EnvironmentInternalError> =>
  error._tag === "N4DeviceNotFoundError" ||
  error._tag === "N4RemotePausedError" ||
  error._tag === "N4PairingRequestNotFoundError"
    ? Effect.fail(new EnvironmentHttpBadRequestError({ message: error.message }))
    : AuthHttp.failEnvironmentInternal("internal_error", error);

const layerHandlers = HttpApiBuilder.group(
  N4HttpApi,
  "n4",
  Effect.fnUntraced(function* (handlers) {
    const control = yield* N4Gateway.N4Control;
    return handlers
      .handle(
        "devices",
        Effect.fn("n4.devices")(function* () {
          yield* AuthHttp.requireEnvironmentScope(AuthAccessReadScope);
          return yield* control.snapshot;
        }),
      )
      .handle(
        "renameDevice",
        Effect.fn("n4.renameDevice")(function* (args) {
          yield* AuthHttp.requireEnvironmentScope(AuthAccessWriteScope);
          return yield* control
            .renameDevice(args.payload.id, args.payload.name)
            .pipe(Effect.catch(failControl));
        }),
      )
      .handle(
        "revokeDevice",
        Effect.fn("n4.revokeDevice")(function* (args) {
          yield* AuthHttp.requireEnvironmentScope(AuthAccessWriteScope);
          return yield* control.revokeDevice(args.payload.id).pipe(Effect.catch(failControl));
        }),
      )
      .handle(
        "setRemotePaused",
        Effect.fn("n4.setRemotePaused")(function* (args) {
          yield* AuthHttp.requireEnvironmentScope(AuthAccessWriteScope);
          return yield* control
            .setRemotePaused(args.payload.paused)
            .pipe(Effect.catch(failControl));
        }),
      )
      .handle(
        "createPairingCode",
        Effect.fn("n4.createPairingCode")(function* () {
          const session = yield* AuthHttp.requireEnvironmentScope(AuthAccessWriteScope);
          yield* Effect.logInfo("N4 pairing code created", { by: session.sessionId });
          return yield* control
            .createPairingCode([...session.scopes], session.sessionId)
            .pipe(Effect.catch(failControl));
        }),
      )
      .handle(
        "pairingRequests",
        Effect.fn("n4.pairingRequests")(function* (args) {
          yield* AuthHttp.requireEnvironmentScope(AuthAccessWriteScope);
          return yield* control.pairingRequests(args.query.since);
        }),
      )
      .handle(
        "answerPairingRequest",
        Effect.fn("n4.answerPairingRequest")(function* (args) {
          const session = yield* AuthHttp.requireEnvironmentScope(AuthAccessWriteScope);
          yield* Effect.logInfo("N4 pairing request answered", {
            by: session.sessionId,
            allow: args.payload.allow,
          });
          return yield* control
            .answerPairingRequest(args.payload.id, args.payload.allow, session.sessionId)
            .pipe(Effect.catch(failControl));
        }),
      );
  }),
);

/** `/api/n4/*`, behind the same session auth as the environment API. Empty outside N4 builds. */
export const layerRoutes = isN4Build()
  ? HttpApiBuilder.layer(N4HttpApi).pipe(
      Layer.provide(layerHandlers),
      Layer.provide(layerControl),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    )
  : Layer.empty;
