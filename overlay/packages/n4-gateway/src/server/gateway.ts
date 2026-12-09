import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import { DHLEN, keyPairFromSecret } from "@t3tools/n4-noise";

import { startGateway } from "../node/gateway.ts";
import { N4Devices, N4Secrets } from "./devices.ts";

export const N4_GATEWAY_DEFAULT_PORT = 3774;
const IDENTITY_SECRET = "n4-identity";

const GatewayConfig = Config.all({
  host: Config.String("N4_GATEWAY_HOST").pipe(Config.withDefault("0.0.0.0")),
  port: Config.Port("N4_GATEWAY_PORT").pipe(Config.withDefault(N4_GATEWAY_DEFAULT_PORT)),
});

export class N4GatewayStartError extends Schema.TaggedError<N4GatewayStartError>()(
  "N4GatewayStartError",
  { host: Schema.String, port: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The N4 gateway could not listen on ${this.host}:${this.port}.`;
  }
}

/** The server's long-term X448 identity, created on first use. */
export const serverIdentity = Effect.gen(function* () {
  const secrets = yield* N4Secrets;
  return keyPairFromSecret(yield* secrets.getOrCreateRandom(IDENTITY_SECRET, DHLEN));
});

/**
 * Runs the public Noise gateway in front of the HTTP server's loopback listener until the
 * enclosing scope closes. A gateway that cannot start leaves the server running, local only.
 */
export const runGateway = Effect.gen(function* () {
  const config = yield* GatewayConfig;
  const address = (yield* HttpServer.HttpServer).address;
  if (!("port" in address)) return;
  const devices = yield* N4Devices;
  const staticKeyPair = yield* serverIdentity;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  const gateway = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        startGateway({
          host: config.host,
          port: config.port,
          upstreamHost: NetAddress.isUnspecified(address.address)
            ? "127.0.0.1"
            : NetAddress.formatIp(address.address),
          upstreamPort: address.port,
          staticKeyPair,
          authorize: async (publicKey) =>
            Option.match(await run(devices.authorize(publicKey)), {
              onNone: () => undefined,
              onSome: ({ deviceId, psk }) => ({
                psk,
                onConfirmed: () => void run(devices.markSeen(deviceId).pipe(Effect.ignore)),
              }),
            }),
        }),
      catch: (cause) => new N4GatewayStartError({ host: config.host, port: config.port, cause }),
    }),
    (running) => Effect.promise(running.close),
  );
  yield* Effect.logInfo("N4 gateway listening", { host: config.host, port: gateway.port });
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("N4 gateway did not start; remote access is unavailable", { cause }),
  ),
  Effect.withSpan("N4Gateway.run"),
);
