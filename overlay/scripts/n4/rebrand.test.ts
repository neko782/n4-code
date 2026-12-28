// @effect-diagnostics nodeBuiltinImport:off - Reads the checkout the same way rebrand.ts does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import {
  applyReplacements,
  findT3Names,
  pinReplacements,
  readN4MarkPath,
  rekeyCatalog,
  renameCommandFiles,
  renameDisplay,
  renameProduct,
  renameTranslation,
  replaceMark,
} from "./rebrand.ts";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");

describe("rebrand", () => {
  it("still matches every upstream identity string", () => {
    const written = new Map<string, string>();
    applyReplacements(pinReplacements(), {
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

  it("renames the product, however it is written", () => {
    for (const [from, to] of [
      ["T3 Code and T3 Connect", "N4 Code and T3 Connect"],
      ["<T>Open T3\n  Code</T>", "<T>Open N4\n  Code</T>"],
      ["?name=T3%20Code&url=", "?name=N4%20Code&url="],
      ['msg("Read a T3 thread")', 'msg("Read an N4 thread")'],
      ['"Read\\nRead\\na T3 thread"', '"Read\\nRead\\nan N4 thread"'],
      ["T3's browser needs fonts. Restart T3.", "N4's browser needs fonts. Restart N4."],
      ['msg`Open ${{ app: "T3" }}`', 'msg`Open ${{ app: "N4" }}`'],
      ["<strong>T3</strong> Code", "<strong>N4</strong> Code"],
      [
        "set a separate T3CODE_HOME and pair with it",
        "set a separate N4CODE_HOME and pair with it",
      ],
    ] as const) {
      expect(renameDisplay(from)).toBe(to);
    }
  });

  it("keeps T3's own names and the code's", () => {
    for (const kept of [
      "Sign in to T3 Connect with your T3 account, or link T3 Chat.",
      "Feedback for the T3 team",
      "T3 tools may load late.",
      "T3 Code for GitHub",
      "const { workflow, step } = T3;",
      "globals = { T3: { ...t3, workflow }, Effect };",
      "Export only what `T3.workflow` returned.",
      "Add-Type -Namespace T3 -Name Env; [T3.Env]::Send()",
      "process.env.T3CODE_HOME",
      'home="${T3CODE_HOME:-$HOME/.t3}"',
      "[!T3-INSIGHT-1]",
    ]) {
      expect(renameDisplay(kept)).toBe(kept);
    }
  });

  it("leaves native code's t3 alone", () => {
    expect(renameProduct('static inline t3 f(); fail("T3 Code is not open")')).toBe(
      'static inline t3 f(); fail("N4 Code is not open")',
    );
  });

  it("renames translations in each language's own spelling", () => {
    for (const [from, to] of [
      ["Den T3-Code-Server aktualisieren", "Den N4-Code-Server aktualisieren"],
      ["T3-Threads erstellen", "N4-Threads erstellen"],
      ["この T3 ホームは利用できません", "この N4 ホームは利用できません"],
      ["Ce home T3, puis T3CODE_HOME", "Ce home N4, puis N4CODE_HOME"],
      ["Mit T3-Connect und T3 Connect", "Mit T3-Connect und T3 Connect"],
    ] as const) {
      expect(renameTranslation(from, "Create N4 threads")).toBe(to);
    }
    expect(renameTranslation("Feedback für das T3-Team", "Feedback for the T3 team")).toBe(
      "Feedback für das T3-Team",
    );
  });

  it("drops the advice to link T3 Connect in every language", () => {
    const catalog = rekeyCatalog({
      englishBefore: { old: "Only this computer. Link T3 Connect for a public URL." },
      englishAfter: { new: "Only this computer." },
      localeBefore: {
        old: "このコンピューターだけです。公開 URL には T3 Connect をリンクしてください。",
      },
    });
    expect(catalog).toEqual({ new: "このコンピューターだけです。" });
  });

  it("reports T3's name where the rules missed it", () => {
    expect(findT3Names('x("T3 Code")\n// T3 Code\ny("T3 thing")', "source")).toEqual([
      'x("T3 Code")',
    ]);
    expect(findT3Names('"a": "Mit T3-Code",\n"b": "T3 Connect"', "source")).toHaveLength(1);
    expect(findT3Names('"a": "T3: ready",\n"b": "The T3 team"', "catalog")).toEqual([
      '"a": "T3: ready",',
    ]);
  });

  it("renames the launcher and archive file names", () => {
    for (const [from, to] of [
      ['windows ? ["t3.cmd", "t3.exe"] : ["t3"]', 'windows ? ["n4.cmd", "n4.exe"] : ["n4"]'],
      ['/([\\\\/]t3\\.exe" "__service-launcher")/', '/([\\\\/]n4\\.exe" "__service-launcher")/'],
      ['exec "$T3_RUNTIME_DIR/t3" "$@"', 'exec "$T3_RUNTIME_DIR/n4" "$@"'],
      ["`t3-${version}-${key}`", "`n4-${version}-${key}`"],
      ["`t3-${appVersion}-linux-${arch}.tar.gz`", "`n4-${appVersion}-linux-${arch}.tar.gz`"],
      ["`t3-linux-${arch}`", "`n4-linux-${arch}`"],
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

  it("swaps the mark in JSX, constants, Android drawables and bundled scripts", () => {
    const rest = "V47.56H46.4109V93H33.4509ZM86.7253 93.96Z";
    const path = `M33.4509 93V47.56H15.5309V37H64.3309${rest}`;
    const android = path.replaceAll(/(\d) (\d)/g, "$1,$2");
    expect(replaceMark(`d="${path}" fill`, "M0 0Z")).toBe('d="M0 0Z" fill');
    expect(replaceMark(`PATH =\n  "${path}";`, "M0 0Z")).toBe('PATH =\n  "M0 0Z";');
    expect(replaceMark(`android:pathData="${android}"/>`, "M0 0Z")).toBe(
      'android:pathData="M0 0Z"/>',
    );
    expect(replaceMark(`x4=\\"${path}\\",y`, "M0 0Z")).toBe('x4=\\"M0 0Z\\",y');
  });
});
