import { describe, expect, it } from "vite-plus/test";

import { collectN4, mergeCatalogs } from "./i18n.ts";

const catalogs = (entries: Record<string, Record<string, unknown>>) =>
  new Map(Object.entries(entries));

describe("n4 i18n", () => {
  it("appends N4 translations to upstream's catalogs without reordering them", () => {
    const result = mergeCatalogs({
      before: catalogs({
        "en.json": { up2: "Thread", up1: "Open" },
        "de.json": { up2: "Thread", up1: "Öffnen" },
      }),
      after: catalogs({
        "en.json": { up1: "Open", n4b: ["Last seen ", ["time"]], n4a: "Pair", up2: "Thread" },
        "de.json": { up1: "Öffnen", n4b: ["Last seen ", ["time"]], n4a: "Pair", up2: "Thread" },
      }),
      n4: catalogs({
        "en.json": { n4a: "Pair", n4b: ["Last seen ", ["time"]] },
        "de.json": { n4a: "Koppeln", n4b: ["Zuletzt gesehen ", ["time"]] },
      }),
    });
    expect(JSON.stringify(result.catalogs.get("de.json"))).toBe(
      JSON.stringify({
        up2: "Thread",
        up1: "Öffnen",
        n4a: "Koppeln",
        n4b: ["Zuletzt gesehen ", ["time"]],
      }),
    );
    expect(result.unused).toEqual([]);
    expect(result.untranslated.size).toBe(0);
  });

  it("finds a rehashed N4 string by its English and reports what it cannot place", () => {
    const result = mergeCatalogs({
      before: catalogs({ "en.json": { up: "Pair" }, "de.json": { up: "Koppeln (upstream)" } }),
      after: catalogs({
        "en.json": { up: "Pair", rehashed: "Unpair", fresh: "New" },
        "de.json": { up: "Koppeln (upstream)", rehashed: "Unpair", fresh: "New" },
      }),
      n4: catalogs({
        "en.json": { old: "Unpair", gone: "Pair" },
        "de.json": { old: "Entkoppeln", gone: "Koppeln" },
      }),
    });
    expect(result.catalogs.get("de.json")).toEqual({
      up: "Koppeln (upstream)",
      rehashed: "Entkoppeln",
      fresh: "New",
    });
    expect(result.unused).toEqual(["gone"]);
    expect(result.untranslated.get("de.json")).toEqual(["fresh"]);
  });

  it("collects the keys the upstream base lacks", () => {
    const n4 = collectN4({
      base: catalogs({ "en.json": { up: "Open" }, "de.json": { up: "Öffnen" } }),
      current: catalogs({
        "en.json": { up: "Open", n4: "Pair" },
        "de.json": { up: "Öffnen", n4: "Koppeln" },
      }),
    });
    expect(Object.fromEntries(n4)).toEqual({
      "en.json": { n4: "Pair" },
      "de.json": { n4: "Koppeln" },
    });
  });
});
