# N4 Code

> **N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.**

N4 Code is [T3 Code](https://github.com/pingdotgg/t3code) with end-to-end encrypted remote access
(a Noise gateway with ML-KEM hybrid forward secrecy), device pairing, data isolated in `~/.n4`,
T3's services switched off, and its own name and icons. See [overlay/N4.md](overlay/N4.md) for the
fork's rules and design.

This repo holds only what N4 changes. Upstream is never copied here.

## Layout

| Path                             | What it is                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------ |
| `upstream.lock`                  | The pinned pingdotgg/t3code commit                                             |
| `overlay/`                       | Every file N4 adds, at its real path in the tree                               |
| `patches/`                       | One `<upstream path>.patch` per upstream file N4 changes                       |
| `tools/`                         | `materialize`, `export` and `bump`, plain Node (24+) with no dependencies      |
| `.github/workflows/nightly.yml`  | Bumps the pin and builds unsigned desktop, Android and iOS artifacts           |

Not stored: `pnpm-lock.yaml` and the translation catalogs (`apps/*/src/i18n/translations/*.json`).
Materialize regenerates them with `pnpm install` and `scripts/n4/i18n.ts`, and export skips them.

## Commands

```sh
node tools/materialize.ts ../n4-work [--reference ../t3code] [--pin <rev>]
node tools/export.ts ../n4-work [--pin <rev>]
node tools/bump.ts [upstream/main] [--dir ../n4-code-bump] [--reference ../t3code]
```

- **materialize** checks out upstream at the pin (a fresh blob-less clone, or with `--reference` a
  worktree of a local t3code clone), copies `overlay/` in, applies `patches/` with
  `git apply --3way`, regenerates the generated files, and commits `n4: overlay + patches` and
  `n4: generated` on a detached HEAD. A conflict where N4 only added single-line imports merges by
  itself; any other conflict is named per patch and left as markers in the tree.
- **export** writes the tree's whole change against the pin back into `overlay/` and `patches/`,
  deleting what no longer applies. Materialize then export gives no diff.
- **bump** materializes at a newer upstream, typechecks the packages N4 touches, runs the N4 tests,
  `vp run i18n:check` and a rebrand dry run, and only then rewrites `patches/` and `upstream.lock`.

Dev loop: materialize (or reuse a tree), edit and test there, export, commit here. Tests for the
tools: `node --test tools/`. Building and CI setup: [overlay/n4/BUILDING.md](overlay/n4/BUILDING.md).
