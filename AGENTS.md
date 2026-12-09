# n4-code

This repo is N4 Code's source as an overlay and patches on a pinned upstream T3 Code commit.
Read [docs/DEVELOPING.md](docs/DEVELOPING.md) for the layout, commands and dev loop,
[docs/RELEASING.md](docs/RELEASING.md) for versions, channels and CI, and
[overlay/N4.md](overlay/N4.md) for the fork's rules (they win over upstream's AGENTS.md for N4
work). README.md is for users only; keep technical content out of it.

- Never edit `patches/` by hand. Materialize a tree, change the files there, and run
  `node tools/export.ts <tree>`. Overlay files may be edited directly, but test them in a tree.
- Keep upstream edits to the one-line hooks N4.md allows: a first-line import and one call line.
- Don't commit generated files: `pnpm-lock.yaml` and `apps/*/src/i18n/translations/*.json`. N4's
  strings go in `overlay/n4/i18n` (see `overlay/n4/BUILDING.md`).
- One concern per commit. Moving a pin is its own commit (`node tools/bump.ts [--channel stable]`).
- Patches are shared by both channels. A stable-only difference goes in `patches-stable/` via
  `tools/export.ts --stable-override`, never in `patches/`.
- Put materialized trees next to this repo, not inside it or in `/tmp`, and never point a test
  server at `~/.t3` or `~/.n4`.
- After changing `tools/`, run `node --test tools/`.
- CI must not run while the repo is private: every job keeps `if: ${{ !github.event.repository.private }}`,
  and workflows trigger only on `schedule` and `workflow_dispatch`.
