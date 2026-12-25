// @effect-diagnostics nodeBuiltinImport:off - Reads this machine's network addresses.
import * as NodeOS from "node:os";

import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import { N4_DISCOVERY_PORT } from "../discovery.ts";
import { startDiscoveryResponder } from "../node/discovery.ts";
import { startGateway } from "../node/gateway.ts";
import { N4_GATEWAY_DEFAULT_PORT } from "../pairing.ts";
import { N4Control } from "./control.ts";
import { N4Devices } from "./devices.ts";
import { localGatewayUrls } from "./localUrls.ts";
import { runTunnel } from "./tunnel.ts";

// Reading the interfaces is cheap, and Node has no event for a changed network.
const LOCAL_ADDRESS_INTERVAL = Duration.seconds(10);

const GatewayConfig = Config.all({
  host: Config.String("N4_GATEWAY_HOST").pipe(Config.withDefault("0.0.0.0")),
  port: Config.Port("N4_GATEWAY_PORT").pipe(Config.withDefault(N4_GATEWAY_DEFAULT_PORT)),
  discoveryPort: Config.Int("N4_DISCOVERY_PORT").pipe(Config.withDefault(N4_DISCOVERY_PORT)),
});

export class N4GatewayStartError extends Schema.TaggedError<N4GatewayStartError>()(
  "N4GatewayStartError",
  { host: Schema.String, port: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The N4 gateway could not listen on ${this.host}:${this.port}.`;
  }
}

/**
 * Runs the public TLS gateway in front of the HTTP server's loopback listener until the
 * enclosing scope closes. A gateway that cannot start leaves the server running, local only.
 */
const isPortInUse = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EADDRINUSE";

export const runGateway = Effect.gen(function* () {
  const config = yield* GatewayConfig;
  const address = (yield* HttpServer.HttpServer).address;
  if (!("port" in address)) return;
  const devices = yield* N4Devices;
  const control = yield* N4Control;
  const context = yield* Effect.context<never>();
  const run = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);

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
          authorize: (deviceId) =>
            Option.match(runSync(devices.authorize(deviceId)), {
              onNone: () => undefined,
              onSome: (psk) => ({
                psk,
                onConfirmed: (session) => {
                  session.sendControl(runSync(control.directoryNotice));
                  void run(devices.markSeen(deviceId).pipe(Effect.ignore));
                },
              }),
            }),
          pairing: (lookupId) => Option.getOrUndefined(runSync(control.pairingFor(lookupId))),
        }),
      catch: (cause) => new N4GatewayStartError({ host: config.host, port: config.port, cause }),
    }),
    (running) =>
      control.attachGateway(Option.none()).pipe(Effect.andThen(Effect.promise(running.close))),
  ).pipe(
    Effect.tapError((error) =>
      control.gatewayFailed({
        reason: isPortInUse(error.cause) ? "portInUse" : "failed",
        port: config.port,
      }),
    ),
  );
  yield* control.attachGateway(Option.some(gateway));
  yield* Effect.logInfo("N4 gateway listening", { host: config.host, port: gateway.port });
  yield* Effect.suspend(() =>
    control.setLocalUrls(localGatewayUrls(config.host, gateway.port, NodeOS.networkInterfaces())),
  ).pipe(
    Effect.andThen(Effect.sleep(LOCAL_ADDRESS_INTERVAL)),
    Effect.forever,
    // Untraced: a span every few seconds would only fill the trace log.
    Effect.withTracerEnabled(false),
    Effect.catchCause((cause) => Effect.logWarning("N4 local addresses stopped", { cause })),
    Effect.forkScoped,
  );
  yield* runTunnel(gateway.port).pipe(
    Effect.catchCause((cause) => Effect.logWarning("N4 tunnel stopped", { cause })),
    Effect.forkScoped,
  );

  // Discovery only helps devices find the gateway; without it they use n4-meet or an address.
  if (config.discoveryPort <= 0) return;
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        startDiscoveryResponder({
          host: config.host,
          port: config.discoveryPort,
          gatewayPort: gateway.port,
          resolve: (lookupId) =>
            Option.getOrUndefined(runSync(control.discoverySecretFor(lookupId))),
        }),
      catch: (cause) =>
        new N4GatewayStartError({ host: config.host, port: config.discoveryPort, cause }),
    }),
    (responder) => Effect.promise(responder.close),
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("N4 LAN discovery is unavailable", { cause: error.cause }),
    ),
  );
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("N4 gateway did not start; remote access is unavailable", { cause }),
  ),
  Effect.withSpan("N4Gateway.run"),
);
