# N4 brand assets

Placeholder art for N4 Code. `scripts/n4/rebrand.ts` renders these into every icon, favicon,
and wordmark at build time; nothing here is committed over upstream files.

- `n4-mark.svg` — the "N4" mark. Its path is drawn in the same box as upstream's mark
  (`viewBox="15.5309 37 94.3941 56.96"`), so the rebrand swaps the path in place.
- `icon-background` colors live in `scripts/n4/rebrand.ts` (`ICON_COLORS`).

Replace `n4-mark.svg` with real art when you have it; keep the same viewBox.
