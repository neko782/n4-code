# N4 brand assets

`scripts/n4/icons.ts` renders these into every app icon, favicon and Android layer at build time
(called by `scripts/n4/rebrand.ts`); nothing here is committed over upstream files.

- `n4-mark.svg`: the "N4" mark. It is drawn in the same box as upstream's mark
  (`viewBox="15.5309 37 94.3941 56.96"`), so the rebrand swaps the path in place in wordmarks,
  widgets, DMG backgrounds and the Icon Composer letter layers. Keep the viewBox and a single
  `<path>`.
- `n4-mark-16.svg`: the same mark hand-fitted to a 16 px grid, used for 16 px favicons and the
  16 px Windows icon, where the vector mark blurs.

Stable is a near-black tile with the silver mark. Nightly and dev keep upstream's night-sky and
blueprint art: the PNG/ICO icons are composed from those Icon Composer layers without the letter
layer, and the Android backgrounds are upstream's.

Preview every rendition, with upstream's icons beside N4's:

```sh
node scripts/n4/icons.ts --sheet /path/to/contact-sheet.png
```
