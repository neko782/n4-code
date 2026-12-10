#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - A one-shot CI build step; plain Node keeps it easy to audit.
// @effect-diagnostics globalConsole:off - Progress lines for the CI log.
/**
 * Renders N4's icons from n4/assets into upstream's icon files, in place, at each file's existing
 * size. `scripts/n4/rebrand.ts` calls `renderIcons` (after swapping the mark into the Icon Composer
 * layers); on its own it only previews:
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

// Nightly and dev keep upstream's night-sky and blueprint art, composed from their Icon Composer
// layers minus the letter layer; production is a plain near-black tile.
const ART_PROJECTS = {
  nightly: BRAND_ASSET_PATHS.nightlyIconComposerProject,
  development: BRAND_ASSET_PATHS.developmentIconComposerProject,
} as const;

interface ComposerLayer {
  readonly "image-name": string;
  readonly hidden?: boolean;
  readonly opacity?: number;
  readonly position?: { readonly scale?: number; readonly "translation-in-points"?: number[] };
}

// Icon Composer centres each layer on a 1024 pt canvas at its SVG size times `scale`, shifted by
// `translation-in-points`; the first layer listed is on top.
function channelArt(channel: Channel): string {
  if (channel === "production") return "";
  const project = ART_PROJECTS[channel];
  const icon = JSON.parse(read(`${project}/icon.json`)) as {
    groups: ReadonlyArray<{ layers: ReadonlyArray<ComposerLayer> }>;
  };
  const layers = icon.groups
    .flatMap((group) => group.layers)
    .filter((layer) => !layer.hidden && layer["image-name"] !== "text.svg")
    .toReversed();
  return layers
    .map((layer) => {
      // Icon Composer ignores SVG filters (the clouds' blur); drop them to match its output.
      const svg = read(`${project}/Assets/${layer["image-name"]}`).replaceAll(
        / filter="url\(#[^)]*\)"/g,
        "",
      );
      const width = Number(svg.match(/ width="([\d.]+)"/)?.[1]);
      const height = Number(svg.match(/ height="([\d.]+)"/)?.[1]);
      const scale = layer.position?.scale ?? 1;
      const [dx, dy] = layer.position?.["translation-in-points"] ?? [0, 0];
      const w = width * scale;
      const h = height * scale;
      const href = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
      return `<image href="${href}" x="${512 + dx! - w / 2}" y="${512 + dy! - h / 2}" width="${w}" height="${h}" opacity="${layer.opacity ?? 1}" preserveAspectRatio="none"/>`;
    })
    .join("");
}

type Shape = "square" | "rounded" | "macos" | "layer";

interface IconStyle {
  readonly channel: Channel;
  readonly shape: Shape;
  readonly mark?: string;
}

// A continuous-curvature ("squircle") tile like upstream's: each corner is a superellipse patch
// (exponent 3) spanning 37% of the side.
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

const DEFS = `<linearGradient id="m" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="0.12" stop-color="#FAFAFA"/><stop offset="0.6" stop-color="#C9C9C9"/><stop offset="1" stop-color="#8C8C8C"/></linearGradient><linearGradient id="b" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0A0A0A"/><stop offset="1" stop-color="#000000"/></linearGradient><linearGradient id="r" x1="0" y1="0" x2="0.3" y2="1"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0.42"/><stop offset="0.25" stop-color="#FFFFFF" stop-opacity="0.06"/><stop offset="0.8" stop-color="#FFFFFF" stop-opacity="0.04"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0.16"/></linearGradient>`;

// Sizes in a 1024 canvas. "square" is opaque edge to edge (iOS and Android legacy icons, which
// the OS masks), "rounded" has transparent corners, "macos" follows Apple's 824 px grid, and
// "layer" is an Android adaptive foreground: no background, mark inside the 66% safe zone.
function iconSvg(style: IconStyle, size: number, marks: Marks): string {
  const inset = style.shape === "macos" ? 100 : 0;
  const body = 1024 - inset * 2;
  const tile = style.shape === "square" ? "M0 0H1024V1024H0Z" : tilePath(inset, inset, body);
  const detailed = size >= 64;
  const art = channelArt(style.channel);
  const background =
    style.shape === "layer"
      ? ""
      : `<clipPath id="t"><path d="${tile}"/></clipPath><g clip-path="url(#t)"><path d="${tile}" fill="url(#b)"/>${
          art ? `<g transform="translate(${inset} ${inset}) scale(${body / 1024})">${art}</g>` : ""
        }${
          // A faint glass rim, brighter at the top, as on upstream's tiles.
          detailed ? `<path d="${tile}" fill="none" stroke="url(#r)" stroke-width="10"/>` : ""
        }</g>`;
  if (size <= 16 && style.shape !== "layer") {
    // The 16 px mark is drawn on whole pixels; scale it as one unit so edges stay crisp.
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><defs>${DEFS}</defs>${background}<g transform="scale(64)"><path fill="${style.mark ?? "#EDEDED"}" d="${marks.pixel}"/></g></svg>`;
  }
  // The mark is 94.39 wide and fills 78% of the tile, like upstream's letters.
  const scale = (body * (style.shape === "layer" ? 0.5 : 0.78)) / 94.3941;
  // Monochrome layers (mark colour set) must stay one flat colour: no shadow or bevel.
  const shadow =
    detailed && !style.mark
      ? `<filter id="s" x="-20%" y="-20%" width="140%" height="150%"><feGaussianBlur in="SourceAlpha" stdDeviation="${(6 / scale).toFixed(3)}"/><feOffset dy="${(8 / scale).toFixed(3)}"/><feComponentTransfer><feFuncA type="linear" slope="0.6"/></feComponentTransfer><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>`
      : "";
  const bevel =
    detailed && !style.mark
      ? ` stroke="#FFFFFF" stroke-opacity="0.75" stroke-width="${(7 / scale).toFixed(3)}"`
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><defs>${DEFS}${shadow}</defs>${background}<g transform="translate(512 512) scale(${scale}) translate(-62.728 -65.48)"><path fill="${style.mark ?? "url(#m)"}"${bevel}${shadow ? ' filter="url(#s)"' : ""} d="${marks.vector}"/></g></svg>`;
}

const channelOf = (file: string): Channel =>
  file.startsWith("assets/nightly/")
    ? "nightly"
    : file.startsWith("assets/dev/")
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
    // One foreground for every variant; upstream's per-channel Android backgrounds stay as they are.
    png("apps/mobile/assets/android-icon-foreground.png", { shape: "layer" }),
    png("apps/mobile/assets/android-icon-mark.png", { shape: "layer", mark: "#FFFFFF" }),
    png("apps/mobile/assets/android-notification-icon.png", { shape: "layer", mark: "#FFFFFF" }),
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

/** Renders every icon in place. Returns the number of files written. */
export async function renderIcons(markPath: string): Promise<number> {
  const marks = { ...readMarks(), vector: markPath };
  const list = targets();
  for (const target of list) {
    NodeFS.writeFileSync(at(target.file), await renderTarget(target, marks));
  }
  return list.length;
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
    const before = NodeFS.readFileSync(at(big));
    const after = await render(iconSvg({ channel, shape: "rounded" }, 1024, marks), 1024);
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
    rows.push({ input: before, top: top + 24, left: 0 });
    rows.push({ input: after, top: top + 24, left: 1044 });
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
  // Android draws the shared foreground over each channel's upstream background in a mask.
  const foreground = await render(
    iconSvg({ channel: "production", shape: "layer" }, 1024, marks),
    cell,
  );
  const mask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${cell}" height="${cell}"><circle cx="${cell / 2}" cy="${cell / 2}" r="${cell / 2}"/></svg>`,
  );
  const backgrounds = [
    [
      "production",
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${cell}" height="${cell}"><rect width="100%" height="100%" fill="#000000"/></svg>`,
      ),
    ],
    ["nightly", NodeFS.readFileSync(at("apps/mobile/assets/android-icon-background-nightly.png"))],
    ["development", NodeFS.readFileSync(at("apps/mobile/assets/android-icon-background-dev.png"))],
  ] as const;
  for (const [index, [channel, background]] of backgrounds.entries()) {
    const masked = await sharp(background)
      .resize(cell, cell)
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
