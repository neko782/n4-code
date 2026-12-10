# N4 brand assets

`scripts/n4/icons.ts` renders these into every app icon, favicon and Android layer at build time
(called by `scripts/n4/rebrand.ts`); nothing here is committed over upstream files.

- `n4-mark.svg`: the "N4" mark. It is drawn in the same box as upstream's mark
  (`viewBox="15.5309 37 94.3941 56.96"`), so the rebrand swaps the path in place in wordmarks,
  widgets, DMG backgrounds and the Icon Composer letter layers. Keep the viewBox and a single
  `<path>`.
- `n4-mark-16.svg`: the same mark hand-fitted to a 16 px grid, used for 16 px favicons and the
  16 px Windows icon, where the vector mark blurs.

Every channel is the flat white mark on one flat colour (`ICON_BACKGROUNDS` in
`scripts/n4/icons.ts`): near-black stable, indigo nightly, blue dev. The rebrand also flattens
upstream's Android backgrounds and Icon Composer projects to that colour.

Preview every rendition, with upstream's icons beside N4's:

```sh
node scripts/n4/icons.ts --sheet /path/to/contact-sheet.png
```
