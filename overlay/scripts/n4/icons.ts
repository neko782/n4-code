#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - A one-shot CI build step; plain Node keeps it easy to audit.
// @effect-diagnostics globalConsole:off - Progress lines for the CI log.
/**
 * Renders N4's icons from n4/assets into upstream's icon files, in place, at each file's existing
 * size. `scripts/n4/rebrand.ts` calls `renderIcons`; on its own it only previews:
 *
 *   node scripts/n4/icons.ts --sheet <out.png>
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import sharp from "sharp";

import { BRAND_ASSET_PATHS } from "../lib/brand-assets.ts";
import { encodePngIco, readPngDimensions, WINDOWS_ICON_SIZES } from "../lib/icon-export.ts";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const at = (relative: string) => NodePath.join(ROOT, relative);
const read = (relative: string) => NodeFS.readFileSync(at(relative), "utf8");

type Channel = "production" | "nightly" | "development";

// The mark stays mint everywhere (Android shares one foreground layer); the channel shows in the
// background colour.
const MARK = "#7CE0C3";
export const ICON_THEMES = {
  production: { background: "#0E1525", mark: MARK },
  nightly: { background: "#2B1B4F", mark: MARK },
  development: { background: "#0B3D3A", mark: MARK },
} as const satisfies Record<Channel, { background: string; mark: string }>;

const pathOf = (file: string) => {
  const match = read(file).match(/ d="([^"]+)"/);
  if (!match?.[1]) throw new Error(`icons: ${file} has no path`);
  return match[1];
};

type Shape = "square" | "rounded" | "macos" | "layer";

interface IconStyle {
  readonly channel: Channel;
  readonly shape: Shape;
  readonly mark?: string;
}

// Sizes in a 1024 canvas. "square" is opaque edge to edge (iOS and Android legacy icons, which
// the OS masks), "rounded" has transparent corners, "macos" follows Apple's 824 px grid, and
// "layer" is an Android adaptive foreground: no background, mark inside the 66% safe zone.
function iconSvg(style: IconStyle, size: number, marks: { vector: string; pixel: string }): string {
  const theme = ICON_THEMES[style.channel];
  const inset = style.shape === "macos" ? 100 : 0;
  const body = 1024 - inset * 2;
  const radius = style.shape === "square" ? 0 : style.shape === "macos" ? body * 0.2237 : 184;
  const background =
    style.shape === "layer"
      ? ""
      : `<rect x="${inset}" y="${inset}" width="${body}" height="${body}" rx="${radius}" fill="${theme.background}"/>`;
  const fill = style.mark ?? theme.mark;
  if (size <= 16 && style.shape !== "layer") {
    // The 16 px mark is drawn on whole pixels; scale it as one unit so edges stay crisp.
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 16 16"><rect width="16" height="16" rx="${radius / 64}" fill="${theme.background}"/><path fill="${fill}" d="${marks.pixel}"/></svg>`;
  }
  // The mark is 94.39 wide: about 60% of the body, or 80% at favicon sizes so it stays legible.
  const width = style.shape === "layer" ? 0.48 : size <= 48 ? 0.8 : 0.6;
  const scale = (body * width) / 94.3941;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">${background}<g transform="translate(512 512) scale(${scale}) translate(-62.728 -65.48)"><path fill="${fill}" d="${marks.vector}"/></g></svg>`;
}

const channelOf = (file: string): Channel =>
  file.startsWith("assets/nightly/") || file.includes("-nightly")
    ? "nightly"
    : file.startsWith("assets/dev/") || file.includes("-dev")
      ? "development"
      : "production";

const shapeOf = (file: string): Shape =>
  file.includes("-macos-")
    ? "macos"
    : file.includes("-ios-") || file.includes("apple-touch")
      ? "square"
      : "rounded";

interface Target {
  readonly file: string;
  readonly sizes: ReadonlyArray<number>;
  readonly style: IconStyle;
  readonly ico?: boolean;
}

function targets(): ReadonlyArray<Target> {
  const pngSize = (file: string) => readPngDimensions(NodeFS.readFileSync(at(file))).width;
  const png = (file: string, style?: Partial<IconStyle>): Target => ({
    file,
    sizes: [pngSize(file)],
    style: { channel: channelOf(file), shape: shapeOf(file), ...style },
  });
  const files = Object.values(BRAND_ASSET_PATHS).filter((file) => !file.endsWith(".icon"));
  return [
    ...files
      .filter((file) => file.endsWith(".png"))
      .map((file) =>
        // Legacy Android launchers and Expo's iOS icon read the universal/iOS PNGs unmasked.
        png(file),
      ),
    ...files
      .filter((file) => file.endsWith(".ico"))
      .map((file): Target => ({
        file,
        sizes: file.includes("windows") ? WINDOWS_ICON_SIZES : [16, 32, 48],
        style: { channel: channelOf(file), shape: "rounded" },
        ico: true,
      })),
    // The checked-in web public icons are the production set; dev servers override them.
    png("apps/web/public/apple-touch-icon.png", { channel: "production" }),
    png("apps/web/public/favicon-16x16.png", { channel: "production" }),
    png("apps/web/public/favicon-32x32.png", { channel: "production" }),
    png("apps/web/public/icon-192x192.png", { channel: "production" }),
    png("apps/web/public/icon-512x512.png", { channel: "production" }),
    {
      file: "apps/web/public/favicon.ico",
      sizes: [16, 32, 48],
      style: { channel: "production", shape: "rounded" },
      ico: true,
    },
    png("apps/mobile/assets/android-icon-foreground.png", { shape: "layer" }),
    png("apps/mobile/assets/android-icon-mark.png", { shape: "layer", mark: "#FFFFFF" }),
    png("apps/mobile/assets/android-notification-icon.png", { shape: "layer", mark: "#FFFFFF" }),
  ];
}

async function render(svg: string, size: number): Promise<Buffer> {
  return sharp(Buffer.from(svg), { density: 72 }).resize(size, size).png().toBuffer();
}

async function renderTarget(
  target: Target,
  marks: { vector: string; pixel: string },
): Promise<Buffer> {
  const images = await Promise.all(
    target.sizes.map(async (size) => ({
      size,
      contents: await render(iconSvg(target.style, size, marks), size),
    })),
  );
  return target.ico ? encodePngIco(images) : images[0]!.contents;
}

// Upstream ships its night-sky and blueprint art as Android backgrounds and Icon Composer layers;
// N4 replaces both with its channel colour.
const ANDROID_BACKGROUNDS = {
  "apps/mobile/assets/android-icon-background-dev.png": "development",
  "apps/mobile/assets/android-icon-background-nightly.png": "nightly",
} as const satisfies Record<string, Channel>;

const APP_CONFIG = "apps/mobile/app.config.ts";
const APP_CONFIG_COLORS: ReadonlyArray<readonly [string, string]> = [
  [
    'androidAdaptiveBackgroundColor: "#347FF8"',
    `androidAdaptiveBackgroundColor: "${ICON_THEMES.development.background}"`,
  ],
  [
    'androidAdaptiveBackgroundColor: "#111533"',
    `androidAdaptiveBackgroundColor: "${ICON_THEMES.nightly.background}"`,
  ],
  [
    'androidAdaptiveBackgroundColor: "#000000"',
    `androidAdaptiveBackgroundColor: "${ICON_THEMES.production.background}"`,
  ],
];

const ICON_COMPOSER_PROJECTS = {
  [BRAND_ASSET_PATHS.productionIconComposerProject]: "production",
  [BRAND_ASSET_PATHS.nightlyIconComposerProject]: "nightly",
  [BRAND_ASSET_PATHS.developmentIconComposerProject]: "development",
} as const satisfies Record<string, Channel>;

const extendedSrgb = (hex: string) =>
  `extended-srgb:${[1, 3, 5].map((i) => (Number.parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5)).join(",")},1.00000`;

function writeIconComposerProject(project: string, channel: Channel, markPath: string): void {
  const theme = ICON_THEMES[channel];
  const assets = at(NodePath.join(project, "Assets"));
  NodeFS.rmSync(assets, { recursive: true, force: true });
  NodeFS.mkdirSync(assets, { recursive: true });
  // Same 128 box as upstream's text.svg, so the mark keeps its place in the layer.
  NodeFS.writeFileSync(
    NodePath.join(assets, "mark.svg"),
    `<svg width="128" height="128" viewBox="0 0 128 128" fill="none" xmlns="http://www.w3.org/2000/svg">\n  <path d="${markPath}" fill="${theme.mark}"/>\n</svg>\n`,
  );
  const icon = {
    fill: { solid: extendedSrgb(theme.background) },
    groups: [
      {
        layers: [
          {
            "image-name": "mark.svg",
            name: "Mark",
            position: { scale: 6.5, "translation-in-points": [0, 0] },
          },
        ],
        shadow: { kind: "neutral", opacity: 0.5 },
        translucency: { enabled: true, value: 0.5 },
      },
    ],
    "supported-platforms": { circles: ["watchOS"], squares: "shared" },
  };
  NodeFS.writeFileSync(
    at(NodePath.join(project, "icon.json")),
    `${JSON.stringify(icon, null, 2)}\n`,
  );
}

/** Renders every icon in place. Returns the number of files written. */
export async function renderIcons(markPath: string): Promise<number> {
  const marks = { vector: markPath, pixel: pathOf("n4/assets/n4-mark-16.svg") };
  const list = targets();
  for (const target of list) {
    NodeFS.writeFileSync(at(target.file), await renderTarget(target, marks));
  }
  for (const [file, channel] of Object.entries(ANDROID_BACKGROUNDS)) {
    const { width, height } = readPngDimensions(NodeFS.readFileSync(at(file)));
    const background = ICON_THEMES[channel].background;
    NodeFS.writeFileSync(
      at(file),
      await sharp({ create: { width, height, channels: 4, background } })
        .png()
        .toBuffer(),
    );
  }
  let config = read(APP_CONFIG);
  for (const [from, to] of APP_CONFIG_COLORS) {
    if (!config.includes(from)) throw new Error(`icons: ${APP_CONFIG} no longer contains ${from}`);
    config = config.replace(from, to);
  }
  NodeFS.writeFileSync(at(APP_CONFIG), config);
  for (const [project, channel] of Object.entries(ICON_COMPOSER_PROJECTS)) {
    writeIconComposerProject(project, channel, markPath);
  }
  return (
    list.length +
    Object.keys(ANDROID_BACKGROUNDS).length +
    Object.keys(ICON_COMPOSER_PROJECTS).length
  );
}

/** One row per target, each rendition at actual size and, below 64 px, magnified. */
export async function renderContactSheet(out: string): Promise<void> {
  const marks = {
    vector: pathOf("n4/assets/n4-mark.svg"),
    pixel: pathOf("n4/assets/n4-mark-16.svg"),
  };
  const cell = 160;
  const label = (text: string) =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${cell * 4}" height="20"><text x="4" y="15" font-family="sans-serif" font-size="13" fill="#333">${text}</text></svg>`,
    );
  const rows: Array<{ input: Buffer; top: number; left: number }> = [];
  let top = 0;
  let widest = 0;
  for (const target of targets()) {
    rows.push({ input: label(target.file), top, left: 0 });
    let left = 0;
    for (const size of target.sizes) {
      const png = await render(iconSvg(target.style, size, marks), size);
      const shown = size > cell ? await sharp(png).resize(cell, cell).png().toBuffer() : png;
      const shownSize = Math.min(size, cell);
      rows.push({
        input: shown,
        top: top + 20 + (cell - shownSize) / 2,
        left: left + (cell - shownSize) / 2,
      });
      left += cell;
      if (size < 64) {
        const zoom = Math.floor(cell / size);
        const big = await sharp(png)
          .resize(size * zoom, size * zoom, { kernel: "nearest" })
          .png()
          .toBuffer();
        rows.push({
          input: big,
          top: top + 20 + (cell - size * zoom) / 2,
          left: left + (cell - size * zoom) / 2,
        });
        left += cell;
      }
    }
    widest = Math.max(widest, left, cell * 4);
    top += cell + 30;
  }
  // Android shows the foreground over the background inside a circle or squircle mask.
  for (const channel of ["production", "nightly", "development"] as const) {
    const masked = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><defs><clipPath id="c"><circle cx="512" cy="512" r="512"/></clipPath></defs><g clip-path="url(#c)"><rect width="1024" height="1024" fill="${ICON_THEMES[channel].background}"/>${iconSvg({ channel, shape: "layer" }, 1024, marks).replace(/^<svg[^>]*>|<\/svg>$/g, "")}</g></svg>`,
    );
    rows.push({ input: label(`android adaptive (${channel}, circle mask)`), top, left: 0 });
    rows.push({ input: await render(masked.toString(), cell), top: top + 20, left: 0 });
    top += cell + 30;
  }
  await sharp({ create: { width: widest, height: top, channels: 4, background: "#e8e8e8" } })
    .composite(rows)
    .png()
    .toFile(out);
}

if (import.meta.main) {
  const index = process.argv.indexOf("--sheet");
  const out = index === -1 ? undefined : process.argv[index + 1];
  if (!out) throw new Error("usage: node scripts/n4/icons.ts --sheet <out.png>");
  await renderContactSheet(NodePath.resolve(out));
  console.log(`icons: wrote ${out}`);
}
