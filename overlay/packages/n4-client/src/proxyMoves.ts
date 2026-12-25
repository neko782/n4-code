import {
  connectionRoutes,
  routeHttpBaseUrl,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { N4ProxyMove } from "@t3tools/n4-gateway/desktop";

export type { N4ProxyMove };

export interface RepointN4Options {
  readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly moves: ReadonlyArray<N4ProxyMove>;
  /** Saves `httpBaseUrl` as the environment's address, keeping its credential. */
  readonly update: (input: {
    readonly environmentId: EnvironmentId;
    readonly httpBaseUrl: string;
  }) => Promise<unknown>;
  /** Stops the app using an environment whose address now reaches someone else. */
  readonly disable: (environmentId: EnvironmentId) => Promise<unknown>;
}

const originOf = (url: string) => (URL.canParse(url) ? new URL(url).origin : undefined);

/**
 * Points every saved environment that still names a move's old port at its new one. An
 * environment that can't be repointed is disabled: its saved address would hand its requests,
 * credential included, to whatever now holds the old port. Resolves with the moves that need
 * nothing more, so the platform can stop tracking them.
 */
export async function repointN4Environments(
  options: RepointN4Options,
): Promise<ReadonlyArray<N4ProxyMove>> {
  const settled: N4ProxyMove[] = [];
  for (const move of options.moves) {
    const from = originOf(move.from);
    if (from === undefined) continue;
    let ok = true;
    for (const [environmentId, entry] of options.entries) {
      const routes = connectionRoutes(entry);
      const stale = routes.filter((route) => {
        const httpBaseUrl = routeHttpBaseUrl(route);
        return httpBaseUrl !== null && originOf(httpBaseUrl) === from;
      });
      if (stale.length === 0) continue;
      // Upstream's update edits an environment's first bearer route, so only that shape is safe.
      const bearer = routes.filter((route) => route.target._tag === "BearerConnectionTarget");
      const repointed =
        bearer.length === 1 &&
        stale.length === 1 &&
        bearer[0] === stale[0] &&
        (await options.update({ environmentId, httpBaseUrl: move.to }).then(
          () => true,
          () => false,
        ));
      if (repointed) continue;
      ok = false;
      await options.disable(environmentId).catch(() => undefined);
    }
    if (ok) settled.push(move);
  }
  return settled;
}
