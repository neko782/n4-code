import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";

const original = process.env.N4_BUILD;

const setN4Build = (value: string | undefined) => {
  if (value === undefined) delete process.env.N4_BUILD;
  else process.env.N4_BUILD = value;
};

afterEach(() => setN4Build(original));

// Forced on the way a user or a CI runner could, which beats every default.
const forcedOn = { T3CODE_TELEMETRY_ENABLED: "true" };

/** How many requests the real service makes for one listed event. */
const requestsSent = Effect.gen(function* () {
  let requests = 0;
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests += 1;
      return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
    }),
  );
  yield* Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    yield* analytics.record("provider.turn.completed", { provider: "codex" });
    yield* analytics.flush;
  }).pipe(
    Effect.provide(
      AnalyticsService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "n4-telemetry-" }),
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                ...forcedOn,
                T3CODE_TELEMETRY_HOST: "http://localhost",
              }),
            ),
            Layer.succeed(HostProcess.Environment, forcedOn),
            Layer.succeed(HttpClient.HttpClient, client),
            ManagedPolicy.layerTest(),
          ),
        ),
      ),
    ),
  );
  return requests;
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("telemetry in N4 builds", (it) => {
  it.effect("sends nothing, even when the environment turns telemetry on", () =>
    Effect.gen(function* () {
      setN4Build("1");
      assert.equal(yield* requestsSent, 0);
    }),
  );

  it.effect("still sends in upstream builds, so the test above proves something", () =>
    Effect.gen(function* () {
      setN4Build(undefined);
      assert.equal(yield* requestsSent, 1);
    }),
  );
});
