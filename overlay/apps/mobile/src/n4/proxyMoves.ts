import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { repointN4Environments, type N4ProxyMove } from "@t3tools/n4-client";

import { environmentCatalog } from "../connection/catalog";
import { updateBearerConnection } from "../connection/onboarding";
import { appAtomRegistry } from "../state/atom-registry";

// Loaded only when a proxy moved, so the proxies can start before the connection runtime loads.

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

/**
 * Points each saved environment still naming a moved proxy's old port at its new one, or
 * disables it so it shows as off rather than talking to whatever holds the old port. Resolves
 * with the moves that are done.
 */
export async function repointMovedN4Servers(
  moves: ReadonlyArray<N4ProxyMove>,
): Promise<ReadonlyArray<N4ProxyMove>> {
  const options = { reportFailure: false, reportDefect: false } as const;
  return repointN4Environments({
    entries: await savedEnvironments(),
    moves,
    update: (input) =>
      succeeded(runAtomCommand(appAtomRegistry, updateBearerConnection, input, options)),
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
}
