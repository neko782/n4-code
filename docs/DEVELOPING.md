# Developing N4 Code

N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.
The fork's rules and design are in [overlay/N4.md](../overlay/N4.md). Releases and CI are in
[RELEASING.md](RELEASING.md).

This repo holds only what N4 changes. Upstream is never copied here.

## Layout

| Path                     | What it is                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `upstream.lock`          | The nightly pin: a pingdotgg/t3code commit on `main`                                |
| `upstream-stable.lock`   | The stable pin: `<sha> <tag>` of upstream's latest stable release                   |
| `overlay/`               | Every file N4 adds, at its real path in the tree                                    |
| `patches/`               | One `<upstream path>.patch` per upstream file N4 changes, shared by both channels   |
| `patches-stable/`        | Stable-only replacements for a shared patch that cannot apply at the stable pin     |
| `tools/`                 | `materialize`, `export`, `bump` and CI's `release`, plain Node (24+), no dependencies |
| `.github/`               | Nightly, stable and web workflows and the composite actions they share                   |

Not stored: `pnpm-lock.yaml` and the translation catalogs (`apps/*/src/i18n/translations/*.json`).
Materialize regenerates them with `pnpm install` and `scripts/n4/i18n.ts`, and export skips them.

## Commands

```sh
node tools/materialize.ts ../n4-work [--reference ../t3code] [--pin <rev> | --channel stable]
node tools/export.ts ../n4-work [--pin <rev> | --stable-override <path>]
node tools/bump.ts [<rev>] [--channel nightly|stable] [--dir ../n4-code-bump] [--reference ../t3code]
```

- **materialize** checks out upstream at the pin (a fresh blob-less clone, or with `--reference` a
  worktree of a local t3code clone), copies `overlay/` in, applies `patches/` with
  `git apply --3way` (with `--channel stable`, at the stable pin and using `patches-stable/` where
  present), regenerates the generated files, and commits `n4: overlay + patches` and
  `n4: generated` on a detached HEAD. A conflict where N4 only added single-line imports merges by
  itself; any other conflict is named per patch and left as markers in the tree.
- **export** writes the tree's whole change against the pin back into `overlay/` and `patches/`,
  deleting what no longer applies. Materialize then export gives no diff.
- **bump** materializes at a newer upstream, typechecks the packages N4 touches (those without a
  `typecheck` script with `effect-tsgo tsc`, failing only on errors in N4's files), runs the N4 tests
  (after building the pinned OpenSSL's `openssl` command, so the TLS policy tests run against
  `s_client`/`s_server` 3.5 instead of skipping on a runner's older OpenSSL),
  `vp run i18n:check` and a rebrand dry run, and only then rewrites the lock (and, for nightly,
  `patches/`). A nightly bump also checks that the patches still apply at the stable pin and
  reports it without failing. The nightly channel defaults to upstream's newest
  `vX.Y.Z-nightly.YYYYMMDD.N` tag and never moves the pin back (pass `upstream/main` or a commit to
  go past it); the stable channel defaults to upstream's newest `vX.Y.Z` tag.

## Dev loop

1. Materialize a tree next to this repo (or reuse one), never inside it or in `/tmp`.
2. Edit, run and test there. The tree is a normal T3 Code checkout; its `n4/BUILDING.md` covers
   translations, local builds and brand IDs.
3. `node tools/export.ts <tree>`, review `git diff`, commit here. One concern per commit.

Keep upstream edits to the hooks N4.md allows (a first-line import and one call line). Never edit
`patches/` by hand. Tests for the tools: `node --test tools/`.

## A patch that differs between channels

The patches are shared: one change has to apply at both the nightly and the stable pin. When
upstream moved code between its last stable release and `main`, a patch can apply at one and not the
other. Prefer making the hook robust (smaller context, a first-line import plus one call). When that
is not possible:

```sh
node tools/materialize.ts ../n4-stable --channel stable   # leaves conflict markers in the file
# resolve the file in ../n4-stable
node tools/export.ts ../n4-stable --stable-override <path>
```

That writes `patches-stable/<path>.patch`, used instead of `patches/<path>.patch` only when
materializing the stable channel. An empty change deletes the override. A file only stable needs
changed gets an override with no shared patch, and a shared patch for a file upstream added after its
last stable release gets an empty override, which fails once stable has the file. Once upstream releases a
stable version with the change, delete the override (a stable bump that applies the shared patch
cleanly is the signal).
