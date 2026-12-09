import { isN4Build } from "@t3tools/n4-build";
import * as N4Gateway from "@t3tools/n4-gateway/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerActivation from "./serverActivation.ts";

/** The public Noise gateway, parked until the server activates. Empty outside N4 builds. */
export const layerGateway = isN4Build()
  ? Layer.effectDiscard(ServerActivation.forkParked(N4Gateway.runGateway)).pipe(
      Layer.provide(N4Gateway.layerDevices),
      Layer.provideMerge(
        Layer.effect(
          N4Gateway.N4Secrets,
          Effect.gen(function* () {
            return N4Gateway.fromSecretStore(yield* ServerSecretStore.ServerSecretStore);
          }),
        ),
      ),
      Layer.provide(ServerSecretStore.layer),
    )
  : Layer.empty;
