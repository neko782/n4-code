import * as assert from "node:assert/strict";
import { test } from "node:test";

import { nightlyTagsToPrune, previousTag } from "./release.ts";

test("nightlyTagsToPrune keeps the newest nightlies, every stable release and the feed release", () => {
  const nightly = (day: number, run: number) => ({
    tagName: `v0.1.16-nightly.202612${String(day).padStart(2, "0")}.${4_000_000 + run}`,
  });
  const releases = [
    nightly(3, 3),
    { tagName: "update-feed" },
    nightly(10, 12),
    { tagName: "v0.1.15-n4.1" },
    nightly(1, 1),
    nightly(9, 11),
    { tagName: "v0.1.16-nightly.20261201.4580" },
  ];
  assert.deepEqual(nightlyTagsToPrune(releases, 2), [
    "v0.1.16-nightly.20261203.4000003",
    "v0.1.16-nightly.20261201.4000001",
  ]);
  assert.deepEqual(nightlyTagsToPrune(releases, 10), []);
});

test("previousTag finds the newest older release on the same channel", () => {
  const releases = [
    { tagName: "v0.1.16-n4.1" },
    { tagName: "v0.1.15-n4.2" },
    { tagName: "v0.1.17-nightly.20261210.4000012" },
    { tagName: "update-feed" },
    { tagName: "v0.1.15-n4.1" },
  ];
  assert.equal(previousTag(releases, "stable", "0.1.16-n4.1"), "v0.1.15-n4.2");
  assert.equal(previousTag(releases, "stable", "0.1.15-n4.1"), "");
  assert.equal(previousTag(releases, "nightly", "0.1.17-nightly.20261211.4000013"), 
    "v0.1.17-nightly.20261210.4000012",
  );
});
