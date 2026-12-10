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
  renameCommandFiles,
  renameDisplay,
  renameTranslation,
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

  it("renames the launcher and archive file names", () => {
    for (const [from, to] of [
      ['windows ? ["t3.cmd", "t3.exe"] : ["t3"]', 'windows ? ["n4.cmd", "n4.exe"] : ["n4"]'],
      ['/([\\\\/]t3\\.exe" "__service-launcher")/', '/([\\\\/]n4\\.exe" "__service-launcher")/'],
      ['exec "$T3_RUNTIME_DIR/t3" "$@"', 'exec "$T3_RUNTIME_DIR/n4" "$@"'],
      ["`t3-${version}-${key}`", "`n4-${version}-${key}`"],
    ] as const) {
      expect(renameCommandFiles(from)).toBe(to);
    }
    for (const kept of ["`t3-${targetKey}`", "~/.t3", '"t3/cli"', "t3-resource-monitor"]) {
      expect(renameCommandFiles(kept)).toBe(kept);
    }
  });

  it("renames the t3 command in prose, not code or other t3 names", () => {
    for (const [from, to] of [
      ["Run `t3 pair` or \\`t3\\`.", "Run `n4 pair` or \\`n4\\`."],
      ['msg("Could not add t3 to PATH")', 'msg("Could not add n4 to PATH")'],
      ['"Could not install a t3 launcher"', '"Could not install an n4 launcher"'],
      ["installed · t3@${version}", "installed · n4@${version}"],
      ["sudo npx t3 browser setup", "sudo n4 browser setup"],
      ["<code>t3</code>", "<code>n4</code>"],
    ] as const) {
      expect(renameDisplay(from)).toBe(to);
    }
    for (const code of [
      "const t3 = resolve(name); if (t3 !== undefined) return t3;",
      "({ t3, spec }) => t3.value ?? spec.value",
      'owner: "t3"',
      "/^t3[-_ ]?code/",
      "~/.t3/runtime t3.json t3.chat t3://app",
      "For example, t3 or t3/ produces t3/add-search.",
    ]) {
      expect(renameDisplay(code)).toBe(code);
    }
    expect(renameTranslation("Der t3-Befehl, t3.json")).toBe("Der n4-Befehl, t3.json");
  });

  it("ships a mark drawn in upstream's box", () => {
    expect(readN4MarkPath()).toMatch(/^M15\.5309 37/);
  });
});
