// @effect-diagnostics nodeBuiltinImport:off - Reads the checkout the same way rebrand.ts does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import {
  applyReplacements,
  IDENTITY_REPLACEMENTS,
  readN4MarkPath,
  rekeyCatalog,
  renameDisplay,
} from "./rebrand.ts";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");

describe("rebrand", () => {
  it("still matches every upstream identity string", () => {
    const written = new Map<string, string>();
    applyReplacements(IDENTITY_REPLACEMENTS, {
      read: (file) => NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8"),
      write: (file, contents) => written.set(file, contents),
    });
    for (const contents of written.values()) {
      expect(contents).not.toContain(`"com.t3tools.t3code`);
    }
  });

  it("fails loudly when upstream drifts", () => {
    expect(() =>
      applyReplacements([{ file: "a", from: "missing", to: "x" }], {
        read: () => "contents",
        write: () => undefined,
      }),
    ).toThrow(/no longer contains/);
  });

  it("carries translations over to renamed keys", () => {
    const catalog = rekeyCatalog({
      englishBefore: {
        old: ["Open ", ["name"], " in T3 Code"],
        plural: [["n", "plural", { one: ["T3 Code removed one"] }]],
        same: "Thread",
      },
      englishAfter: {
        new: ["Open ", ["name"], " in N4 Code"],
        plural2: [["n", "plural", { one: ["N4 Code removed one"] }]],
        same: "Thread",
      },
      localeBefore: {
        old: [["name"], " in T3 Code öffnen"],
        plural: [["n", "plural", { one: ["T3 Code hat eins entfernt"] }]],
        same: "Faden",
      },
    });
    expect(catalog).toEqual({
      new: [["name"], " in N4 Code öffnen"],
      plural2: [["n", "plural", { one: ["N4 Code hat eins entfernt"] }]],
      same: "Faden",
    });
  });

  it("renames only the product name", () => {
    expect(renameDisplay("T3 Code and T3 Connect")).toBe("N4 Code and T3 Connect");
  });

  it("ships a mark drawn in upstream's box", () => {
    expect(readN4MarkPath()).toMatch(/^M15\.5309 37/);
  });
});
