#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - A one-shot CI build step; plain Node keeps it easy to audit.
// @effect-diagnostics globalConsole:off - Progress lines for the CI log.
/**
 * Rebrands this checkout as N4 Code, in place, for a CI build. Never commit its output.
 *
 *   N4_BUILD=1 node scripts/n4/rebrand.ts
 *
 * Every replacement must match: when upstream moves a string, the nightly fails here instead
 * of shipping a half-branded build.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { N4_BRAND } from "@t3tools/n4-build";
import sharp from "sharp";

import { BRAND_ASSET_PATHS } from "../lib/brand-assets.ts";
import { encodePngIco, readPngDimensions, WINDOWS_ICON_SIZES } from "../lib/icon-export.ts";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const at = (relative: string) => NodePath.join(ROOT, relative);
const read = (relative: string) => NodeFS.readFileSync(at(relative), "utf8");
const write = (relative: string, contents: string | Buffer) =>
  NodeFS.writeFileSync(at(relative), contents);

const T3_NAME = "T3 Code";
const N4_NAME = N4_BRAND.displayName;
const { appId, serviceName, urlScheme } = N4_BRAND;
const REPO_URL = `https://github.com/${N4_BRAND.releaseRepository}`;
const INSTALL_URL = `${REPO_URL}#install`;

export const ICON_COLORS = { background: "#0E1525", mark: "#7CE0C3" } as const;

// Identity: app IDs, URL schemes, profile directories. Separate IDs keep an N4 install from
// sharing T3 Code's Electron profile, deep links, launcher entries, or mobile bundle.

interface Replacement {
  readonly file: string;
  readonly from: string;
  readonly to: string;
}

const r = (file: string, pairs: ReadonlyArray<readonly [string, string]>) =>
  pairs.map(([from, to]): Replacement => ({ file, from, to }));

export const IDENTITY_REPLACEMENTS: ReadonlyArray<Replacement> = [
  ...r("packages/n4-build/src/baked.ts", [
    ["N4_BUILD_BAKED: boolean = false", "N4_BUILD_BAKED: boolean = true"],
  ]),
  ...r("scripts/build-desktop-artifact.ts", [
    ['const DESKTOP_APP_ID = "com.t3tools.t3code";', `const DESKTOP_APP_ID = "${appId}";`],
    ['"T3-Code-', '"N4-Code-'],
    ['schemes: ["t3code", "t3code-dev"]', `schemes: ["${urlScheme}", "${urlScheme}-dev"]`],
    ['executableName: "t3code"', `executableName: "${serviceName}"`],
    [
      'maintainer: "T3 Tools <hello@t3.codes>"',
      'maintainer: "N4 Code <noreply@users.noreply.github.com>"',
    ],
    ['StartupWMClass: "com.t3tools.T3Code"', `StartupWMClass: "${appId}"`],
    [
      "=/usr/share/metainfo/com.t3tools.t3code.metainfo.xml",
      `=/usr/share/metainfo/${appId}.metainfo.xml`,
    ],
    ["/usr/share/doc/t3code/", `/usr/share/doc/${serviceName}/`],
    [
      '    name: "t3code",\n    version: appVersion,',
      `    name: "${serviceName}",\n    version: appVersion,`,
    ],
    ['homepage: "https://t3.codes"', `homepage: "${REPO_URL}"`],
    ['author: "T3 Tools"', 'author: "N4 Code contributors"'],
  ]),
  ...r("apps/desktop/package.json", [
    ['"productName": "T3 Code (Beta)"', `"productName": "${N4_NAME}"`],
  ]),
  ...r("apps/desktop/src/electron/ElectronProtocol.ts", [
    ['DESKTOP_PRODUCTION_SCHEME = "t3code"', `DESKTOP_PRODUCTION_SCHEME = "${urlScheme}"`],
    [
      'DESKTOP_DEVELOPMENT_SCHEME = "t3code-dev"',
      `DESKTOP_DEVELOPMENT_SCHEME = "${urlScheme}-dev"`,
    ],
  ]),
  ...r("apps/desktop/src/app/DesktopUserData.ts", [
    [
      '{ current: "t3code-dev", legacy: "T3 Code (Dev)" }',
      `{ current: "${serviceName}-dev", legacy: "${serviceName}-dev" }`,
    ],
    [
      '{ current: "t3code-v2", legacy: "T3 Code (Alpha)" }',
      `{ current: "${serviceName}", legacy: "${serviceName}" }`,
    ],
    [
      'path.join(input.appDataDirectory, "t3code", "Local State")',
      `path.join(input.appDataDirectory, "${serviceName}", "Local State")`,
    ],
  ]),
  ...r("apps/desktop/src/app/DesktopEnvironment.ts", [
    [
      'isDevelopment ? "com.t3tools.t3code.dev" : "com.t3tools.t3code"',
      `isDevelopment ? "${appId}.dev" : "${appId}"`,
    ],
  ]),
  ...r("apps/desktop/src/app/DesktopEarlyElectronStartup.ts", [
    [
      'isDevelopment ? "com.t3tools.T3Code.Development.desktop" : "com.t3tools.T3Code.desktop"',
      `isDevelopment ? "${appId}.Development.desktop" : "${appId}.desktop"`,
    ],
  ]),
  ...r("apps/mobile/app.config.ts", [
    ['"com.t3tools.t3code', `"${appId}`],
    ['scheme: "t3code', `scheme: "${urlScheme}`],
    ['appleTeamId: "ARK85ZXQ4Z",\n', ""],
  ]),
  // Links: T3's download and install pages offer T3 Code, not N4.
  ...r("apps/web/src/branding.ts", [
    [
      'DESKTOP_DOWNLOAD_URL = "https://t3.codes/download"',
      `DESKTOP_DOWNLOAD_URL = "${REPO_URL}/releases"`,
    ],
    ['MOBILE_APP_URL = "https://t3.codes/mobile"', `MOBILE_APP_URL = "${INSTALL_URL}"`],
  ]),
  ...r("apps/web/src/lib/bootError.ts", [
    ['DOWNLOAD_URL = "https://t3.codes/download"', `DOWNLOAD_URL = "${REPO_URL}/releases"`],
  ]),
  ...r("apps/server/src/project/ManagedProjectFolders.ts", [
    ['"Created in [T3 Code](https://t3.codes)."', `"Created in [${N4_NAME}](${REPO_URL})."`],
  ]),
  ...r("apps/server/src/policy/policyTemplates.ts", [
    ['"Remote: phones, other computers, app.t3.codes"', '"Remote: phones and other computers"'],
    // macOS managed preferences are per app ID: N4 reads and writes its own domain.
    ["com.t3tools.t3code", appId],
    ['namespace="T3Tools.Policies.T3Code"', 'namespace="N4Code.Policies.N4Code"'],
  ]),
  ...r("packages/shared/src/managedPolicyFile.ts", [
    [
      '"/Library/Managed Preferences/com.t3tools.t3code.plist"',
      `"/Library/Managed Preferences/${appId}.plist"`,
    ],
    ['"SOFTWARE\\\\Policies\\\\T3Tools\\\\T3Code"', '"SOFTWARE\\\\Policies\\\\N4Code\\\\N4Code"'],
  ]),
  ...r("apps/server/src/auth/McpOAuth.ts", [
    [
      '"Outside MCP clients get app.t3.codes thread links"',
      `"Outside MCP clients get ${urlScheme}:// thread links"`,
    ],
  ]),
  ...r("apps/mobile/src/components/T3Wordmark.tsx", [
    ['accessibilityLabel="T3"', 'accessibilityLabel="N4"'],
  ]),
  ...r("apps/web/src/components/sidebar/SidebarChrome.tsx", [
    ['<T3Wordmark aria-label="T3"', '<T3Wordmark aria-label="N4"'],
  ]),
  ...r("apps/mobile/src/widgets/subscriptionUsageSnapshot.ts", [
    ['{ app: "T3" }', '{ app: "N4" }'],
  ]),
  ...r("apps/mobile/src/features/settings/SettingsThreadRowsRouteScreen.tsx", [
    ['text: "T3", color', 'text: "N4", color'],
  ]),
];

export function applyReplacements(
  replacements: ReadonlyArray<Replacement>,
  files: { read: (file: string) => string; write: (file: string, contents: string) => void },
): void {
  const pending = new Map<string, string>();
  for (const { file, from, to } of replacements) {
    const contents = pending.get(file) ?? files.read(file);
    if (!contents.includes(from)) {
      throw new Error(`rebrand: ${file} no longer contains ${JSON.stringify(from)}`);
    }
    pending.set(file, contents.split(from).join(to));
  }
  for (const [file, contents] of pending) files.write(file, contents);
}

// Display name: user-visible "T3 Code" in every client and server source tree.

const DISPLAY_ROOTS = [
  "apps/web/src",
  "apps/web/index.html",
  "apps/web/public/manifest.webmanifest",
  "apps/web/vite.config.ts",
  "apps/web/vite",
  "apps/desktop/resources",
  "apps/desktop/scripts",
  "apps/desktop/gnome-extension",
  "apps/mobile/src",
  "apps/mobile/app.config.ts",
  "apps/desktop/src",
  "apps/server/src",
  "packages/shared/src",
  "packages/client-runtime/src",
  "packages/contracts/src",
  "scripts/build-desktop-artifact.ts",
];
const DISPLAY_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mjs",
  ".html",
  ".webmanifest",
  ".json",
  ".svg",
  ".nsh",
]);

function* walk(relative: string): Generator<string> {
  const stat = NodeFS.statSync(at(relative));
  if (stat.isFile()) {
    yield relative;
    return;
  }
  for (const entry of NodeFS.readdirSync(at(relative), { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "translations") continue;
    const child = NodePath.posix.join(relative, entry.name);
    if (entry.isDirectory()) yield* walk(child);
    else if (DISPLAY_EXTENSIONS.has(NodePath.extname(entry.name)) && !/\.test\./.test(entry.name))
      yield child;
  }
}

export const renameDisplay = (text: string) => text.split(T3_NAME).join(N4_NAME);

function rewriteDisplayNames(): number {
  let changed = 0;
  for (const root of DISPLAY_ROOTS) {
    for (const file of walk(root)) {
      const before = read(file);
      const after = renameDisplay(before);
      if (after !== before) {
        write(file, after);
        changed += 1;
      }
    }
  }
  return changed;
}

// Catalogs: GT keys each message by a hash of its English, so renaming the English moves the
// key. Regenerate, then carry every translation over to its renamed key through en.json.

type Catalog = Record<string, unknown>;

const renameDeep = (value: unknown): unknown =>
  typeof value === "string"
    ? renameDisplay(value)
    : Array.isArray(value)
      ? value.map(renameDeep)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renameDeep(item)]))
        : value;

export function rekeyCatalog(input: {
  readonly englishBefore: Catalog;
  readonly englishAfter: Catalog;
  readonly localeBefore: Catalog;
}): Catalog {
  // The same English under different contexts has several keys, so keep the first translated one.
  const translatedByRenamedEnglish = new Map<string, unknown>();
  for (const [key, english] of Object.entries(input.englishBefore)) {
    const translation = input.localeBefore[key];
    const renamed = JSON.stringify(renameDeep(english));
    if (translation === undefined || JSON.stringify(translation) === JSON.stringify(english))
      continue;
    if (!translatedByRenamedEnglish.has(renamed))
      translatedByRenamedEnglish.set(renamed, translation);
  }
  const result: Catalog = {};
  for (const [key, english] of Object.entries(input.englishAfter)) {
    const translation =
      key in input.localeBefore
        ? input.localeBefore[key]
        : translatedByRenamedEnglish.get(JSON.stringify(english));
    result[key] = translation === undefined ? english : renameDeep(translation);
  }
  return result;
}

const CATALOG_APPS = ["apps/web", "apps/mobile", "apps/desktop"];

function readCatalogs(app: string): Map<string, Catalog> {
  const dir = NodePath.posix.join(app, "src/i18n/translations");
  return new Map(
    NodeFS.readdirSync(at(dir))
      .filter((name) => name.endsWith(".json"))
      .map((name) => [name, JSON.parse(read(NodePath.posix.join(dir, name))) as Catalog]),
  );
}

function rekeyCatalogs(before: Map<string, Map<string, Catalog>>): void {
  for (const app of CATALOG_APPS) {
    // Through Node, as in scripts/i18n-check.ts: no pnpm on PATH needed, and Windows can run it.
    NodeChildProcess.execFileSync(process.execPath, ["node_modules/gt/bin/main.js", "generate"], {
      cwd: at(app),
      stdio: "inherit",
    });
    const previous = before.get(app)!;
    const englishBefore = previous.get("en.json")!;
    const englishAfter = readCatalogs(app).get("en.json")!;
    for (const [name, localeBefore] of previous) {
      if (name === "en.json") continue;
      const catalog = rekeyCatalog({ englishBefore, englishAfter, localeBefore });
      write(
        NodePath.posix.join(app, "src/i18n/translations", name),
        `${JSON.stringify(catalog, null, 2)}\n`,
      );
    }
  }
}

// Art: upstream's mark is one SVG path reused by wordmarks, widgets, DMG backgrounds and Icon
// Composer layers. The N4 mark is drawn in the same box, so swapping the path rebrands them all.

const T3_MARK_PATH_PREFIX = "M33.4509 93V47.56H15.5309V37H64.3309";
const MARK_FILES = [
  "apps/desktop/resources/dmg/dmg-background-latest.svg",
  "apps/desktop/resources/dmg/dmg-background-nightly.svg",
  "apps/mobile/assets/widget/T3Mark.svg",
  "apps/mobile/src/components/T3Wordmark.tsx",
  "apps/web/src/components/T3Wordmark.tsx",
  "assets/dev/app-icon.icon/Assets/text.svg",
  "assets/nightly/app-icon.icon/Assets/text.svg",
  "assets/prod/app-icon.icon/Assets/text.svg",
  "assets/prod/logo.svg",
];

export function readN4MarkPath(): string {
  const match = read("n4/assets/n4-mark.svg").match(/ d="([^"]+)"/);
  if (!match?.[1]) throw new Error("rebrand: n4/assets/n4-mark.svg has no path");
  return match[1];
}

function replaceMarkPaths(markPath: string): void {
  for (const file of MARK_FILES) {
    const contents = read(file);
    const start = contents.indexOf(T3_MARK_PATH_PREFIX);
    if (start === -1) throw new Error(`rebrand: ${file} no longer contains the T3 mark path`);
    const end = contents.indexOf('"', start);
    write(file, contents.slice(0, start) + markPath + contents.slice(end));
  }
}

const iconSvg = (
  markPath: string,
  options: { inset?: number; background?: boolean; mark?: string } = {},
) => {
  const inset = options.inset ?? 0;
  const body = 1024 - inset * 2;
  // The mark is 94.39 wide; fill about 60% of the body.
  const scale = (body * 0.6) / 94.3941;
  const radius = inset > 0 ? body * 0.2237 : 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">${
    options.background === false
      ? ""
      : `<rect x="${inset}" y="${inset}" width="${body}" height="${body}" rx="${radius}" fill="${ICON_COLORS.background}"/>`
  }<g transform="translate(512 512) scale(${scale}) translate(-62.728 -65.48)"><path fill="${options.mark ?? ICON_COLORS.mark}" d="${markPath}"/></g></svg>`;
};

async function renderPng(svg: string, size: number): Promise<Buffer> {
  return sharp(Buffer.from(svg)).resize(size, size).png().toBuffer();
}

async function renderIcons(markPath: string): Promise<number> {
  const full = iconSvg(markPath);
  const macos = iconSvg(markPath, { inset: 100 });
  const pngTargets = [
    ...Object.values(BRAND_ASSET_PATHS).filter((file) => file.endsWith(".png")),
    "apps/web/public/apple-touch-icon.png",
    "apps/web/public/favicon-16x16.png",
    "apps/web/public/favicon-32x32.png",
    "apps/web/public/icon-192x192.png",
    "apps/web/public/icon-512x512.png",
  ];
  let count = 0;
  for (const file of pngTargets) {
    const { width } = readPngDimensions(NodeFS.readFileSync(at(file)));
    write(file, await renderPng(file.includes("-macos-") ? macos : full, width));
    count += 1;
  }
  const icoTargets = [
    ...Object.values(BRAND_ASSET_PATHS).filter((file) => file.endsWith(".ico")),
    "apps/web/public/favicon.ico",
  ];
  for (const file of icoTargets) {
    const sizes = file.includes("windows") ? WINDOWS_ICON_SIZES : [16, 32, 48];
    const images = await Promise.all(
      sizes.map(async (size) => ({ size, contents: await renderPng(full, size) })),
    );
    write(file, encodePngIco(images));
    count += 1;
  }
  // Android adaptive layers: the foreground keeps the mark inside the 66% safe zone.
  const foreground = iconSvg(markPath, { inset: 192, background: false });
  const mono = iconSvg(markPath, { inset: 192, background: false, mark: "#FFFFFF" });
  for (const [file, svg] of [
    ["apps/mobile/assets/android-icon-foreground.png", foreground],
    ["apps/mobile/assets/android-icon-mark.png", mono],
    ["apps/mobile/assets/android-notification-icon.png", mono],
  ] as const) {
    const { width } = readPngDimensions(NodeFS.readFileSync(at(file)));
    write(file, await renderPng(svg, width));
    count += 1;
  }
  return count;
}

function writeLinuxMetainfo(): void {
  write(
    "apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>${appId}</id>
  <metadata_license>CC0-1.0</metadata_license>
  <project_license>MIT AND 0BSD</project_license>
  <name>${N4_NAME}</name>
  <summary>Desktop GUI for coding agents</summary>
  <description>
    <p>${N4_NAME} is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.</p>
  </description>
  <launchable type="desktop-id">${serviceName}.desktop</launchable>
  <icon type="stock">${serviceName}</icon>
  <provides>
    <binary>${serviceName}</binary>
  </provides>
  <categories>
    <category>Development</category>
  </categories>
</component>
`,
  );
}

async function main(): Promise<void> {
  if (process.env.N4_BUILD !== "1") {
    throw new Error("rebrand: run with N4_BUILD=1; it rewrites this checkout in place.");
  }
  const catalogsBefore = new Map(CATALOG_APPS.map((app) => [app, readCatalogs(app)]));
  applyReplacements(IDENTITY_REPLACEMENTS, { read, write });
  console.log(`rebrand: ${IDENTITY_REPLACEMENTS.length} identity replacements`);
  console.log(`rebrand: renamed ${T3_NAME} in ${rewriteDisplayNames()} files`);
  rekeyCatalogs(catalogsBefore);
  console.log(`rebrand: rekeyed catalogs in ${CATALOG_APPS.join(", ")}`);
  const markPath = readN4MarkPath();
  replaceMarkPaths(markPath);
  console.log(`rebrand: rendered ${await renderIcons(markPath)} icons`);
  writeLinuxMetainfo();
}

if (import.meta.main) await main();
