import {
  EnvironmentSupervisor,
  type EnvironmentRegistry,
} from "@t3tools/client-runtime/connection";
import {
  createEnvironmentCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  executeEnvironmentHttpRequest,
  RemoteEnvironmentAuthFetchError,
} from "@t3tools/client-runtime/rpc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { N4HttpApi } from "@t3tools/n4-gateway/api";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export { repointN4Environments, type N4ProxyMove, type RepointN4Options } from "./proxyMoves.ts";

const REQUEST_TIMEOUT_MS = 8_000;
// The server holds a new pairing code for up to PAIRING_READY_WAIT (100 s) while its tunnel starts.
const PAIRING_CODE_TIMEOUT_MS = 120_000;
// The server answers a wait for pairing requests within about 25 s.
const PAIRING_REQUESTS_TIMEOUT_MS = 40_000;
const PAIRING_REQUESTS_RETRY = Schedule.spaced("30 seconds");

type N4Client = HttpApiClient.ForApi<typeof N4HttpApi>;

/**
 * Calls `/api/n4/*` on the connected environment with this client's own session. N4 builds have
 * no T3 Connect, so the session is a bearer token or, for the server's own browser, a cookie.
 */
const withN4Client = Effect.fn("n4.withN4Client")(function* <A, E, R>(
  run: (client: N4Client) => Effect.Effect<A, E, R>,
  timeoutMs = REQUEST_TIMEOUT_MS,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(prepared)) {
    return yield* new RemoteEnvironmentAuthFetchError({
      message: "The environment is not connected.",
      cause: supervisor.target._tag,
    });
  }
  const { httpBaseUrl, httpAuthorization } = prepared.value;
  if (httpAuthorization?._tag === "Dpop") {
    return yield* new RemoteEnvironmentAuthFetchError({
      message: "N4 device control needs a direct session.",
      cause: httpAuthorization._tag,
    });
  }
  const baseUrl = new URL("/", httpBaseUrl).toString();
  const client = yield* HttpApiClient.make(N4HttpApi, {
    baseUrl,
    ...(httpAuthorization === null
      ? {}
      : {
          transformClient: (http: HttpClient.HttpClient) =>
            http.pipe(
              HttpClient.mapRequest(HttpClientRequest.bearerToken(httpAuthorization.token)),
            ),
        }),
  });
  const request = run(client);
  return yield* executeEnvironmentHttpRequest(
    `${baseUrl}api/n4`,
    timeoutMs,
    httpAuthorization === null
      ? request.pipe(Effect.provideService(FetchHttpClient.RequestInit, { credentials: "include" }))
      : request,
  );
});

export function createN4EnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  options: {
    /**
     * Devices connect and redeem credentials as upstream sessions, so the environment's access
     * stream is the signal that the device list changed.
     */
    readonly refreshOn?: (environmentId: EnvironmentId) => Atom.Atom<unknown>;
  } = {},
) {
  const devices = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:n4:devices",
    execute: (_input: null) => withN4Client((client) => client.n4.devices({ headers: {} })),
    staleTimeMs: 5_000,
    ...(options.refreshOn === undefined
      ? {}
      : { refreshTrigger: ({ environmentId }) => options.refreshOn!(environmentId) }),
  });
  const refresh = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => registry.refresh(devices({ environmentId, input: null })));
  const mutation = <Input, A, Err>(
    label: string,
    execute: (client: N4Client, input: Input) => Effect.Effect<A, Err, HttpClient.HttpClient>,
  ) =>
    createEnvironmentCommand(runtime, {
      label: `environment-data:n4:${label}`,
      execute: (input: Input, registry, environmentId) =>
        withN4Client((client) => execute(client, input)).pipe(
          Effect.tap(() => refresh(registry, environmentId)),
        ),
    });

  return {
    devices,
    renameDevice: mutation("rename-device", (client, payload: { id: string; name: string }) =>
      client.n4.renameDevice({ headers: {}, payload }),
    ),
    revokeDevice: mutation("revoke-device", (client, payload: { id: string }) =>
      client.n4.revokeDevice({ headers: {}, payload }),
    ),
    /** Unpairs this client's own device, found by its key fingerprint, before it forgets the server. */
    unpairSelf: mutation("unpair-self", (client, fingerprint: string) =>
      client.n4.devices({ headers: {} }).pipe(
        Effect.flatMap((snapshot) => {
          const self = snapshot.devices.find((device) => device.fingerprint === fingerprint);
          return self === undefined
            ? Effect.void
            : client.n4.revokeDevice({ headers: {}, payload: { id: self.id } });
        }),
      ),
    ),
    setRemotePaused: mutation("set-remote-paused", (client, payload: { paused: boolean }) =>
      client.n4.setRemotePaused({ headers: {}, payload }),
    ),
    /**
     * Devices waiting for this environment's owner to allow them, kept current by one waiting
     * request at a time. Needs `access:write`.
     */
    pairingRequests: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:n4:pairing-requests",
      subscribe: (_input: null) =>
        Stream.paginate(undefined as number | undefined, (since) =>
          withN4Client(
            (client) =>
              client.n4.pairingRequests({
                headers: {},
                query: since === undefined ? {} : { since },
              }),
            PAIRING_REQUESTS_TIMEOUT_MS,
          ).pipe(Effect.map((current) => [[current], Option.some(current.version)] as const)),
        ).pipe(Stream.retry(PAIRING_REQUESTS_RETRY)),
    }),
    answerPairingRequest: mutation(
      "answer-pairing-request",
      (client, payload: { id: string; allow: boolean }) =>
        client.n4.answerPairingRequest({ headers: {}, payload }),
    ),
    /**
     * A fresh single-use code per `attempt`, minted when a pairing view first reads it. Codes are
     * never cached past their reader: closing the view drops the code.
     */
    pairingCode: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:n4:pairing-code",
      execute: (_input: { readonly attempt: number }) =>
        withN4Client(
          (client) => client.n4.createPairingCode({ headers: {} }),
          PAIRING_CODE_TIMEOUT_MS,
        ),
      staleTimeMs: Number.POSITIVE_INFINITY,
      idleTtlMs: 0,
    }),
  };
}
