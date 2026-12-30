import { connectionRoutes, routeHttpBaseUrl } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isN4Build } from "@t3tools/n4-build";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../state/atom-registry";
import { forgetN4Server, n4IdentityFingerprint } from "./remotes";
import { n4Environment } from "./state";

const UNPAIR_WAIT_MS = 3_000;

/** The connection controller, with its environment removal done the N4 way. */
export function withN4Removal<Result, Controller extends RemovingController<Result>>(
  controller: Controller & RemovingController<Result>,
): Controller {
  return {
    ...controller,
    removeEnvironment: (environmentId: EnvironmentId) =>
      removeN4Environment(environmentId, () => controller.removeEnvironment(environmentId)),
  };
}

interface RemovingController<Result> {
  readonly removeEnvironment: (environmentId: EnvironmentId) => Promise<Result>;
}

/**
 * Removes an environment, the N4 way in N4 builds: asks the server to unpair this phone (best effort, so an
 * offline server keeps its entry until its owner unpairs it), removes it, then drops its keys.
 */
async function removeN4Environment<Result>(
  environmentId: EnvironmentId,
  remove: () => Promise<Result>,
): Promise<Result> {
  if (!isN4Build()) return remove();
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const httpBaseUrls = (entry ? connectionRoutes(entry) : []).flatMap((route) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    return httpBaseUrl === null ? [] : [httpBaseUrl];
  });
  let fingerprint: string | null = null;
  for (const httpBaseUrl of httpBaseUrls) {
    fingerprint ??= await n4IdentityFingerprint(httpBaseUrl).catch(() => null);
  }
  if (fingerprint) {
    await Promise.race([
      runAtomCommand(
        appAtomRegistry,
        n4Environment.unpairSelf,
        { environmentId, input: fingerprint },
        { reportFailure: false, reportDefect: false },
      ),
      new Promise((resolve) => setTimeout(resolve, UNPAIR_WAIT_MS)),
    ]);
  }
  const result = await remove();
  for (const httpBaseUrl of httpBaseUrls) {
    await forgetN4Server(httpBaseUrl).catch(() => undefined);
  }
  return result;
}
