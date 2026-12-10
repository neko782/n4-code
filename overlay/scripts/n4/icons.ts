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

// A flat white mark on one flat colour per channel.
const MARK = "#FFFFFF";
export const ICON_BACKGROUNDS = {
  production: "#0B0B0F",
  nightly: "#2E2266",
  development: "#1F5FD6",
} as const satisfies Record<Channel, string>;

const pathOf = (file: string) => {
  const match = read(file).match(/ d="([^"]+)"/);
  if (!match?.[1]) throw new Error(`icons: ${file} has no path`);
  return match[1];
};

interface Marks {
  readonly vector: string;
  readonly pixel: string;
}

const readMarks = (): Marks => ({
  vector: pathOf("n4/assets/n4-mark.svg"),
  pixel: pathOf("n4/assets/n4-mark-16.svg"),
});

// Where the mark's visual centre sits in its own coordinates. The box's centre is x 62.73, but the
// thin spur on the right of the 4 weighs little, so centring the box looks shifted left. This is
// the centre of the ink across and of the box down; n4-mark-16.svg can't move by half a pixel.
const MARK_CENTER = { x: 60.1, y: 65 };

type Shape = "square" | "rounded" | "macos" | "layer";

interface IconStyle {
  readonly channel: Channel;
  readonly shape: Shape;
}

// A continuous-curvature ("squircle") tile: each corner is a superellipse patch (exponent 3)
// spanning 37% of the side, close to the platform icon masks.
function tilePath(x: number, y: number, side: number): string {
  const r = side * 0.371;
  const steps = 24;
  const corner = (cx: number, cy: number, from: number) =>
    Array.from({ length: steps + 1 }, (_, i) => {
      const t = ((from + i / steps) * Math.PI) / 2;
      const ux = Math.sign(Math.cos(t)) * Math.abs(Math.cos(t)) ** (2 / 3);
      const uy = Math.sign(Math.sin(t)) * Math.abs(Math.sin(t)) ** (2 / 3);
      return `${(cx + r * ux).toFixed(2)} ${(cy - r * uy).toFixed(2)}`;
    });
  const points = [
    ...corner(x + side - r, y + r, 0),
    ...corner(x + r, y + r, 1),
    ...corner(x + r, y + side - r, 2),
    ...corner(x + side - r, y + side - r, 3),
  ];
  return `M${points.join("L")}Z`;
}

// Sizes in a 1024 canvas. "square" is opaque edge to edge (native iOS icons, which the OS masks),
// "rounded" has transparent corners, "macos" follows Apple's 824 px grid, and
// "layer" is an Android adaptive foreground or monochrome layer: no background, mark inside the
// 66% safe circle.
function iconSvg(style: IconStyle, size: number, marks: Marks): string {
  const inset = style.shape === "macos" ? 100 : 0;
  const body = 1024 - inset * 2;
  const tile = style.shape === "square" ? "M0 0H1024V1024H0Z" : tilePath(inset, inset, body);
  const background =
    style.shape === "layer" ? "" : `<path d="${tile}" fill="${ICON_BACKGROUNDS[style.channel]}"/>`;
  const open = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">${background}`;
  if (size <= 16 && style.shape !== "layer") {
    // The 16 px mark is drawn on whole pixels; scale it as one unit so edges stay crisp.
    return `${open}<g transform="scale(64)"><path fill="${MARK}" d="${marks.pixel}"/></g></svg>`;
  }
  // The mark is 94.39 wide: 70% of the tile, 80% at favicon sizes so it stays legible.
  const width = style.shape === "layer" ? 0.5 : size <= 48 ? 0.8 : 0.7;
  const scale = (body * width) / 94.3941;
  return `${open}<g transform="translate(512 512) scale(${scale}) translate(${-MARK_CENTER.x} ${-MARK_CENTER.y})"><path fill="${MARK}" d="${marks.vector}"/></g></svg>`;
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
    ...files.filter((file) => file.endsWith(".png")).map((file) => png(file)),
    ...files
      .filter((file) => file.endsWith(".ico"))
      .map((file): Target => ({
        file,
        sizes: file.includes("windows") ? WINDOWS_ICON_SIZES : [16, 32, 48],
        style: { channel: channelOf(file), shape: "rounded" },
        ico: true,
      })),
    // The checked-in web public icons are the production set; dev servers override them.
    png("apps/web/public/apple-touch-icon.png"),
    png("apps/web/public/favicon-16x16.png"),
    png("apps/web/public/favicon-32x32.png"),
    png("apps/web/public/icon-192x192.png"),
    png("apps/web/public/icon-512x512.png"),
    {
      file: "apps/web/public/favicon.ico",
      sizes: [16, 32, 48],
      style: { channel: "production", shape: "rounded" },
      ico: true,
    },
    // One white foreground serves every variant; the channel shows in the background.
    png("apps/mobile/assets/android-icon-foreground.png", { shape: "layer" }),
    png("apps/mobile/assets/android-icon-mark.png", { shape: "layer" }),
    png("apps/mobile/assets/android-notification-icon.png", { shape: "layer" }),
  ];
}

async function render(svg: string, size: number): Promise<Buffer> {
  return sharp(Buffer.from(svg), { density: 72 }).resize(size, size).png().toBuffer();
}

async function renderTarget(target: Target, marks: Marks): Promise<Buffer> {
  const images = await Promise.all(
    target.sizes.map(async (size) => ({
      size,
      contents: await render(iconSvg(target.style, size, marks), size),
    })),
  );
  return target.ico ? encodePngIco(images) : images[0]!.contents;
}

// Upstream's Android backgrounds and Icon Composer layers carry its night-sky and blueprint art;
// N4 replaces them with the flat channel colour.
const ANDROID_BACKGROUNDS = {
  "apps/mobile/assets/android-icon-background-dev.png": "development",
  "apps/mobile/assets/android-icon-background-nightly.png": "nightly",
} as const satisfies Record<string, Channel>;

const APP_CONFIG = "apps/mobile/app.config.ts";
const APP_CONFIG_COLORS: ReadonlyArray<readonly [string, string]> = [
  [
    'androidAdaptiveBackgroundColor: "#347FF8"',
    `androidAdaptiveBackgroundColor: "${ICON_BACKGROUNDS.development}"`,
  ],
  [
    'androidAdaptiveBackgroundColor: "#111533"',
    `androidAdaptiveBackgroundColor: "${ICON_BACKGROUNDS.nightly}"`,
  ],
  [
    'androidAdaptiveBackgroundColor: "#000000"',
    `androidAdaptiveBackgroundColor: "${ICON_BACKGROUNDS.production}"`,
  ],
];

const ICON_COMPOSER_PROJECTS = {
  [BRAND_ASSET_PATHS.productionIconComposerProject]: "production",
  [BRAND_ASSET_PATHS.nightlyIconComposerProject]: "nightly",
  [BRAND_ASSET_PATHS.developmentIconComposerProject]: "development",
} as const satisfies Record<string, Channel>;

const extendedSrgb = (hex: string) =>
  `extended-srgb:${[1, 3, 5]
    .map((i) => (Number.parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5))
    .join(",")},1.00000`;

function writeIconComposerProject(project: string, channel: Channel, markPath: string): void {
  const assets = at(NodePath.join(project, "Assets"));
  NodeFS.rmSync(assets, { recursive: true, force: true });
  NodeFS.mkdirSync(assets, { recursive: true });
  // Same 128 box as upstream's text.svg, moved so the mark's visual centre is the layer's.
  NodeFS.writeFileSync(
    NodePath.join(assets, "mark.svg"),
    `<svg width="128" height="128" viewBox="${MARK_CENTER.x - 64} ${MARK_CENTER.y - 64} 128 128" fill="none" xmlns="http://www.w3.org/2000/svg">\n  <path d="${markPath}" fill="${MARK}"/>\n</svg>\n`,
  );
  const icon = {
    fill: { solid: extendedSrgb(ICON_BACKGROUNDS[channel]) },
    groups: [
      {
        layers: [
          {
            "image-name": "mark.svg",
            name: "Mark",
            // 94.39 x 7.6 pt is 70% of the 1024 pt canvas, as in the PNGs.
            position: { scale: 7.6, "translation-in-points": [0, 0] },
          },
        ],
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
  const marks = { ...readMarks(), vector: markPath };
  const list = targets();
  for (const target of list) {
    NodeFS.writeFileSync(at(target.file), await renderTarget(target, marks));
  }
  for (const [file, channel] of Object.entries(ANDROID_BACKGROUNDS)) {
    const { width, height } = readPngDimensions(NodeFS.readFileSync(at(file)));
    const background = ICON_BACKGROUNDS[channel];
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

/**
 * Upstream's icon beside N4's for each channel (1024 px and 32 px, magnified), then every
 * rendition N4 writes, at actual size and magnified below 64 px.
 */
export async function renderContactSheet(out: string): Promise<void> {
  const marks = readMarks();
  const cell = 160;
  const label = (text: string, width = cell * 4) =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20"><text x="4" y="15" font-family="sans-serif" font-size="14" fill="#333">${text}</text></svg>`,
    );
  const rows: Array<{ input: Buffer; top: number; left: number }> = [];
  let top = 0;
  const compare = [
    [
      "production",
      BRAND_ASSET_PATHS.productionLinuxIconPng,
      BRAND_ASSET_PATHS.productionWebFavicon32Png,
    ],
    ["nightly", BRAND_ASSET_PATHS.nightlyLinuxIconPng, BRAND_ASSET_PATHS.nightlyWebFavicon32Png],
    [
      "development",
      BRAND_ASSET_PATHS.developmentUniversalIconPng,
      BRAND_ASSET_PATHS.developmentWebFavicon32Png,
    ],
  ] as const;
  const zoom32 = (png: Buffer) =>
    sharp(png).resize(256, 256, { kernel: "nearest" }).png().toBuffer();
  for (const [channel, big, small] of compare) {
    const before32 = NodeFS.readFileSync(at(small));
    const after32 = await render(iconSvg({ channel, shape: "rounded" }, 32, marks), 32);
    rows.push({
      input: label(
        `${channel}: upstream (before) | N4 (after), 1024 px; then 32 px before/after at 8x and 1x`,
        1400,
      ),
      top,
      left: 0,
    });
    rows.push({ input: NodeFS.readFileSync(at(big)), top: top + 24, left: 0 });
    rows.push({
      input: await render(iconSvg({ channel, shape: "rounded" }, 1024, marks), 1024),
      top: top + 24,
      left: 1044,
    });
    rows.push({ input: await zoom32(before32), top: top + 24, left: 2088 });
    rows.push({ input: await zoom32(after32), top: top + 24, left: 2364 });
    rows.push({ input: before32, top: top + 300, left: 2088 });
    rows.push({ input: after32, top: top + 300, left: 2364 });
    top += 1024 + 60;
  }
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
    top += cell + 30;
  }
  // Android draws the shared foreground over each channel's flat background inside a mask.
  const foreground = await render(
    iconSvg({ channel: "production", shape: "layer" }, 1024, marks),
    cell,
  );
  const mask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${cell}" height="${cell}"><circle cx="${cell / 2}" cy="${cell / 2}" r="${cell / 2}"/></svg>`,
  );
  for (const [index, [channel, color]] of Object.entries(ICON_BACKGROUNDS).entries()) {
    const masked = await sharp({
      create: { width: cell, height: cell, channels: 4, background: color },
    })
      .composite([{ input: foreground }, { input: mask, blend: "dest-in" }])
      .png()
      .toBuffer();
    rows.push({ input: label(`android ${channel}`, cell), top, left: index * (cell + 20) });
    rows.push({ input: masked, top: top + 20, left: index * (cell + 20) });
  }
  top += cell + 30;
  await sharp({ create: { width: 2640, height: top, channels: 4, background: "#e8e8e8" } })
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
