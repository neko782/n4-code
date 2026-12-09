import { describe, expect, it } from "vite-plus/test";

import { dropGenerated, GENERATED_SUBJECT, mergeAddedImports } from "./rebase.ts";

const lines = (...rows: ReadonlyArray<string>) => `${rows.join("\n")}\n`;

describe("n4 rebase", () => {
  it("drops only the generated catalog commit from the todo list", () => {
    const todo = lines(
      "pick 1111111 feat(n4): pairing",
      `pick 2222222 ${GENERATED_SUBJECT}`,
      "# pick 3333333 commented",
    );
    expect(dropGenerated(todo)).toBe(
      lines(
        "pick 1111111 feat(n4): pairing",
        `drop 2222222 ${GENERATED_SUBJECT}`,
        "# pick 3333333 commented",
      ),
    );
  });

  it("puts N4's first-line imports back on top of upstream's new imports", () => {
    const base = lines(
      'import { a } from "a";',
      'import { b } from "b";',
      "",
      "run(a, b);",
      "later();",
      "done();",
    );
    const upstream = lines(
      'import { t } from "t";',
      'import { a } from "a";',
      'import { b } from "b";',
      "",
      "run(a, b, t);",
      "later();",
      "done();",
    );
    const n4 = lines(
      'import { n4 } from "~/n4/hook";',
      'import { a } from "a";',
      'import { b } from "b";',
      "",
      "run(a, b);",
      "later();",
      "n4();",
      "done();",
    );
    expect(mergeAddedImports(base, upstream, n4)).toBe(
      lines(
        'import { n4 } from "~/n4/hook";',
        'import { t } from "t";',
        'import { a } from "a";',
        'import { b } from "b";',
        "",
        "run(a, b, t);",
        "later();",
        "n4();",
        "done();",
      ),
    );
  });

  it("leaves a conflict outside the imports to a human", () => {
    const base = lines('import { a } from "a";', "run(a);");
    const upstream = lines('import { t } from "t";', 'import { a } from "a";', "run(a, t);");
    const n4 = lines('import { n4 } from "~/n4/hook";', 'import { a } from "a";', "n4(run(a));");
    expect(mergeAddedImports(base, upstream, n4)).toBeNull();
  });
});
