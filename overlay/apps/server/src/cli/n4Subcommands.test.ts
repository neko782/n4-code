import { afterEach, assert, it, vi } from "vite-plus/test";

import { n4Commands, n4PairCommand } from "./n4.ts";
import { n4SubcommandEntries, withN4Subcommands } from "./n4Subcommands.ts";

afterEach(() => vi.unstubAllEnvs());

const upstream = ["help", "pair", "feedback", "up", "status", "triage", "connect"].map((name) => ({
  name,
}));
const names = () => withN4Subcommands(upstream).map((entry) => entry.name);

it("lists every N4 command and describes it as the command itself does", async () => {
  const described = ({
    name,
    description,
  }: {
    name: string;
    description?: string | undefined;
  }) => ({
    name,
    description,
  });
  assert.deepStrictEqual(
    n4SubcommandEntries.map(described),
    [n4PairCommand, ...n4Commands].map(described),
  );
  for (const entry of n4SubcommandEntries) {
    assert.strictEqual((await entry.load()).name, entry.name);
  }
});

it("replaces pair and drops the commands that need T3's services in N4 builds", () => {
  vi.stubEnv("N4_BUILD", "1");
  assert.deepStrictEqual(names(), ["help", "status", "pair", "pairing", "devices", "remote"]);
});

it("leaves upstream's commands alone in other builds", () => {
  vi.stubEnv("N4_BUILD", "");
  assert.deepStrictEqual(
    names(),
    upstream.map((entry) => entry.name),
  );
});
