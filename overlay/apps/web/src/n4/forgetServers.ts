import {
  type ConnectionCatalogEntry,
  connectionRoutes,
  routeHttpBaseUrl,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { isN4Build } from "@t3tools/n4-build";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { n4Environment } from "./state";

const UNPAIR_WAIT_MS = 3_000;

/**
 * Before the desktop forgets a server, asks it to unpair this device so the server's list stays
 * honest. Best effort: an offline server keeps the entry until its owner unpairs it.
 */
async function unpairN4Self(environmentId: EnvironmentId): Promise<void> {
  const fingerprint = await window.desktopBridge?.n4?.identityFingerprint().catch(() => null);
  if (!fingerprint) return;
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

/** Stops the desktop proxies behind a removed environment and drops their keys. */
async function forgetN4Servers(entry: ConnectionCatalogEntry): Promise<void> {
  const bridge = window.desktopBridge?.n4;
  if (bridge === undefined) return;
  for (const route of connectionRoutes(entry)) {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl !== null) await bridge.forgetServer(httpBaseUrl).catch(() => undefined);
  }
}

/** Upstream's environment removal, with N4's unpair before it and forget after it. */
export async function withN4Removal<R extends { readonly _tag: string }>(
  environment: { readonly environmentId: EnvironmentId; readonly entry: ConnectionCatalogEntry },
  remove: () => Promise<R>,
): Promise<R> {
  if (!isN4Build()) return remove();
  await unpairN4Self(environment.environmentId);
  const result = await remove();
  if (result._tag === "Success") void forgetN4Servers(environment.entry);
  return result;
}
