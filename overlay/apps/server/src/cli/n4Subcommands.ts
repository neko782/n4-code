import { isN4Build } from "@t3tools/n4-build";

import type { n4Commands, n4PairCommand } from "./n4.ts";

export type N4CliSubcommand = typeof n4PairCommand | (typeof n4Commands)[number];

interface N4SubcommandEntry {
  readonly name: string;
  readonly description: string;
  // Never set, but upstream's descriptor has them and its type guard needs the same shape.
  readonly shortDescription?: string;
  readonly unlisted?: boolean;
  readonly load: () => Promise<N4CliSubcommand>;
}

/** Upstream commands that only reach T3's own services. */
const REMOVED = new Set(["feedback", "up", "triage", "connect"]);

const loadN4Command = async (name: string): Promise<N4CliSubcommand> => {
  const command = (await import("./n4.ts")).n4Commands.find((entry) => entry.name === name);
  if (command === undefined) throw new Error(`N4 has no "${name}" command.`);
  return command;
};

/** Root help shows these descriptions without loading the commands, so they repeat n4.ts's. */
export const n4SubcommandEntries: ReadonlyArray<N4SubcommandEntry> = [
  {
    name: "pair",
    description: "Show a one-time code (and QR) that pairs a new device.",
    load: () => import("./n4.ts").then((m) => m.n4PairCommand),
  },
  {
    name: "pairing",
    description: "List, allow and deny devices waiting to pair.",
    load: () => loadN4Command("pairing"),
  },
  {
    name: "devices",
    description: "List, rename and revoke paired devices.",
    load: () => loadN4Command("devices"),
  },
  {
    name: "remote",
    description: "Pause or resume remote access.",
    load: () => loadN4Command("remote"),
  },
];

/** In N4 builds, drops what needs T3's services and adds N4's commands, replacing upstream's `pair`. */
export function withN4Subcommands<Entry extends { readonly name: string }>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry | N4SubcommandEntry> {
  if (!isN4Build()) return entries;
  const replaced = new Set(n4SubcommandEntries.map((entry) => entry.name));
  return [
    ...entries.filter((entry) => !REMOVED.has(entry.name) && !replaced.has(entry.name)),
    ...n4SubcommandEntries,
  ];
}
