import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { repointN4Environments } from "./proxyMoves.ts";

const bearerRoute = (environmentId: EnvironmentId, httpBaseUrl: string) => {
  const connectionId = `bearer:${environmentId}:${httpBaseUrl}`;
  return {
    target: new BearerConnectionTarget({ environmentId, label: "Box", connectionId }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId,
        environmentId,
        label: "Box",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace("http", "ws"),
      }),
    ),
  };
};

const entry = (
  environmentId: EnvironmentId,
  ...urls: ReadonlyArray<string>
): ConnectionCatalogEntry => {
  const [first, ...rest] = urls.map((url) => bearerRoute(environmentId, url));
  return { ...first!, alternateRoutes: rest, enabled: true };
};

const box = EnvironmentId.make("box");
const other = EnvironmentId.make("other");

function run(entries: ReadonlyArray<ConnectionCatalogEntry>, fail = false) {
  const updated: Array<{ environmentId: string; httpBaseUrl: string }> = [];
  const disabled: string[] = [];
  const result = repointN4Environments({
    entries: new Map(entries.map((saved) => [saved.target.environmentId, saved])),
    moves: [{ from: "http://127.0.0.1:4000", to: "http://127.0.0.1:5000" }],
    update: async (input) => {
      if (fail) throw new Error("no");
      updated.push(input);
    },
    disable: async (environmentId) => {
      disabled.push(environmentId);
    },
  });
  return result.then((settled) => ({ settled, updated, disabled }));
}

describe("repointN4Environments", () => {
  it("points the environment at the proxy's new port", async () => {
    const outcome = await run([
      entry(box, "http://127.0.0.1:4000/"),
      entry(other, "http://127.0.0.1:4001/"),
    ]);
    expect(outcome.updated).toEqual([{ environmentId: box, httpBaseUrl: "http://127.0.0.1:5000" }]);
    expect(outcome.disabled).toEqual([]);
    expect(outcome.settled).toHaveLength(1);
  });

  it("disables the environment rather than leave it on the taken port", async () => {
    const outcome = await run([entry(box, "http://127.0.0.1:4000/")], true);
    expect(outcome.disabled).toEqual([box]);
    expect(outcome.settled).toEqual([]);
  });

  it("disables an environment whose other routes upstream's update could pick instead", async () => {
    const outcome = await run([entry(box, "http://192.168.1.2:3773/", "http://127.0.0.1:4000/")]);
    expect(outcome.updated).toEqual([]);
    expect(outcome.disabled).toEqual([box]);
  });

  it("settles a move no environment names any more", async () => {
    const outcome = await run([entry(box, "http://127.0.0.1:5000/")]);
    expect(outcome).toMatchObject({ updated: [], disabled: [] });
    expect(outcome.settled).toHaveLength(1);
  });
});
