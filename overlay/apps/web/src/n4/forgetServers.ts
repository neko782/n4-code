import {
  type ConnectionCatalogEntry,
  connectionRoutes,
  routeHttpBaseUrl,
} from "@t3tools/client-runtime/connection";
import { isN4Build } from "@t3tools/n4-build";

/** Stops the desktop proxies behind a removed environment and drops their keys. */
async function forgetN4Servers(entry: ConnectionCatalogEntry): Promise<void> {
  const bridge = window.desktopBridge?.n4;
  if (bridge === undefined) return;
  for (const route of connectionRoutes(entry)) {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl !== null) await bridge.forgetServer(httpBaseUrl).catch(() => undefined);
  }
}

/** Upstream's environment removal, with N4's forget after it. */
export async function withN4Removal<R extends { readonly _tag: string }>(
  environment: { readonly entry: ConnectionCatalogEntry },
  remove: () => Promise<R>,
): Promise<R> {
  const result = await remove();
  if (isN4Build() && result._tag === "Success") void forgetN4Servers(environment.entry);
  return result;
}
