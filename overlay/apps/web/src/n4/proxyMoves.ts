import { ConnectionOnboarding } from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { repointN4Environments } from "@t3tools/n4-client";
import * as Effect from "effect/Effect";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const updateBearer = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:n4:repoint-moved-proxy",
  scheduler: createAtomCommandScheduler(),
  concurrency: { mode: "serial", key: () => "n4-proxy-moves" },
  execute: (input: { readonly environmentId: EnvironmentId; readonly httpBaseUrl: string }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.updateBearer(input)),
    ),
});

const savedEnvironments = () =>
  new Promise<ReturnType<typeof readCatalog>["entries"]>((resolve) => {
    const unsubscribe = appAtomRegistry.subscribe(
      environmentCatalog.catalogValueAtom,
      (state) => {
        if (!state.isReady) return;
        queueMicrotask(() => unsubscribe());
        resolve(state.entries);
      },
      { immediate: true },
    );
  });
const readCatalog = () => appAtomRegistry.get(environmentCatalog.catalogValueAtom);

const succeeded = async (run: Promise<{ readonly _tag: string }>) => {
  if ((await run)._tag !== "Success") throw new Error("N4: command failed");
};

let started = false;

/**
 * When the desktop had to move a saved server's proxy off a port another program holds, points
 * the saved environment at the new port; the main process blocks the old one meanwhile. An
 * environment that can't be moved is disabled, so it shows as off instead of failing quietly.
 */
export function repointMovedN4Servers(): void {
  const bridge = window.desktopBridge?.n4;
  if (started || bridge === undefined) return;
  started = true;
  void (async () => {
    const moves = await bridge.proxyMoves();
    if (moves.length === 0) return;
    const options = { reportFailure: false, reportDefect: false } as const;
    const settled = await repointN4Environments({
      entries: await savedEnvironments(),
      moves,
      update: (input) => succeeded(runAtomCommand(appAtomRegistry, updateBearer, input, options)),
      disable: (environmentId) =>
        succeeded(
          runAtomCommand(
            appAtomRegistry,
            environmentCatalog.setEnabled,
            { environmentId, enabled: false },
            options,
          ),
        ),
    });
    if (settled.length < moves.length) {
      console.error("[n4] a saved server's loopback port is taken; its environment was disabled");
    }
    if (settled.length > 0) await bridge.settleProxyMoves(settled);
  })().catch((error: unknown) => {
    started = false;
    console.error("[n4] could not repoint moved servers", error);
  });
}
