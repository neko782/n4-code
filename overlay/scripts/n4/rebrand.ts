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

import { renderIcons } from "./icons.ts";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const at = (relative: string) => NodePath.join(ROOT, relative);
const read = (relative: string) => NodeFS.readFileSync(at(relative), "utf8");
const write = (relative: string, contents: string | Buffer) =>
  NodeFS.writeFileSync(at(relative), contents);

const T3_NAME = "T3 Code";
const N4_NAME = N4_BRAND.displayName;
const { appId, cliName, homeDirName, serviceName, urlScheme } = N4_BRAND;
const REPO_URL = `https://github.com/${N4_BRAND.releaseRepository}`;
const INSTALL_URL = `${REPO_URL}#install`;

// Identity: app IDs, URL schemes, profile directories. Separate IDs keep an N4 install from
// sharing T3 Code's Electron profile, deep links, launcher entries, or mobile bundle.

interface Replacement {
  readonly file: string;
  readonly from: string;
  readonly to: string;
}

const r = (file: string, pairs: ReadonlyArray<readonly [string, string]>) =>
  pairs.map(([from, to]): Replacement => ({ file, from, to }));

const IDENTITY_REPLACEMENTS: ReadonlyArray<Replacement> = [
  // tsdown still writes dist-exe/t3; only the archived copy is renamed.
  ...r("scripts/build-cli-archive.ts", [
    ['"dist-exe", executableName', '"dist-exe", input.platform === "win" ? "t3.exe" : "t3"'],
  ]),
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
    ["com.t3tools.t3code.metainfo.xml", `${appId}.metainfo.xml`],
    ["/usr/share/doc/t3code/", `/usr/share/doc/${serviceName}/`],
    [
      '    name: "t3code",\n    version: appVersion,',
      `    name: "${serviceName}",\n    version: appVersion,`,
    ],
    ['homepage: "https://t3.codes"', `homepage: "${REPO_URL}"`],
    ['author: "T3 Tools"', 'author: "N4 Code contributors"'],
  ]),
  // N4 always sets its own home, so its service launcher stops one check later than upstream's.
  ...r("scripts/smoke-cli-archive.ts", [
    ['"T3CODE_HOME is required"', '"no installed runtime was found"'],
    ['T3CODE_TELEMETRY_ENABLED: "false",', 'N4_TUNNEL: "off",'],
  ]),
  // Upstream builds Windows on Linux, where Electron cannot prepare the server's bytecode cache. N4
  // builds it on Windows, and the cache adds one file per server chunk (243 when this was set), on
  // top of whatever upstream allows.
  ...r("scripts/build-desktop-artifact.ts", [
    ["WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = ", "WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 520 + "],
  ]),
  // The server inside a WSL distro keeps its data in N4's home there, as over SSH.
  ...r("apps/desktop/src/wsl/DesktopWslEnvironment.ts", [
    ["$HOME/.t3/wsl-runtime", `$HOME/${homeDirName}/wsl-runtime`],
    ["${T3CODE_HOME:-}", "${N4CODE_HOME:-}"],
  ]),
  ...r("apps/desktop/src/backend/DesktopBackendConfiguration.ts", [
    ["`T3CODE_HOME=${preflight.t3Home}`", "`N4CODE_HOME=${preflight.t3Home}`"],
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
  ...r("packages/shared/src/cliRelease.ts", [
    [
      'CLI_RELEASE_REPOSITORY = "pingdotgg/t3code"',
      `CLI_RELEASE_REPOSITORY = "${N4_BRAND.releaseRepository}"`,
    ],
  ]),
  ...r("apps/web/src/components/desktopUpdate.logic.ts", [
    [
      'DEFAULT_DESKTOP_RELEASE_REPOSITORY = "pingdotgg/t3code"',
      `DEFAULT_DESKTOP_RELEASE_REPOSITORY = "${N4_BRAND.releaseRepository}"`,
    ],
  ]),
  ...r("apps/web/src/components/GitHubStarPrompt.tsx", [
    ['REPOSITORY = "pingdotgg/t3code"', `REPOSITORY = "${N4_BRAND.releaseRepository}"`],
  ]),
  ...r("packages/client-runtime/src/githubStarPrompt.ts", [
    [
      'GITHUB_STAR_PROMPT_REPOSITORY = "pingdotgg/t3code"',
      `GITHUB_STAR_PROMPT_REPOSITORY = "${N4_BRAND.releaseRepository}"`,
    ],
  ]),
  ...r("apps/desktop/src/app/DesktopStartupRecovery.ts", [
    [
      'RELEASES_URL = "https://github.com/pingdotgg/t3code/releases"',
      `RELEASES_URL = "${REPO_URL}/releases"`,
    ],
  ]),
  ...r("apps/desktop/src/window/DesktopFrontendPages.ts", [
    [
      'GUIDE = "https://t3.codes/docs/custom-frontends"',
      'GUIDE = "https://github.com/pingdotgg/t3code/blob/main/docs/user/custom-frontends.md"',
    ],
    // N4 has no terms of service; LICENSE carries the warranty disclaimer.
    [
      'TERMS = "https://t3.codes/terms-of-service#liability"',
      `TERMS = "${REPO_URL}/blob/main/LICENSE"`,
    ],
    ['escapeHtml(m(msg("Use at your own risk. T3 Tools’ liability is limited.")))', '""'],
    ['escapeHtml(m(msg("Terms of Service")))', '"LICENSE"'],
  ]),
  ...r("apps/server/src/cli/install.ts", [
    ["Keep using npx t3.", "Run it by that path instead."],
    ['"irm https://t3.codes/install.ps1 | iex"', `"${REPO_URL}/releases"`],
    ['"curl -fsSL https://t3.codes/install.sh | sh"', `"${REPO_URL}/releases"`],
    [
      "Only the standalone t3 can install itself.",
      "Run this from the unpacked release folder, n4-${packageJson.version}-<platform>-<arch>.",
    ],
    ["Use \\`${script}\\`, or", "Get it from ${script}, or"],
  ]),
  // How an installed n4 recognises its own versions and launchers; update and uninstall rely on it.
  ...r("apps/server/src/cloud/pinnedRuntime.ts", [
    [String.raw`t3(?:\.exe)?$/i`, String.raw`${cliName}(?:\.exe)?$/i`],
  ]),
  ...r("apps/server/src/cli/invocation.ts", [
    [String.raw`\/versions\/[^/]+\/t3$/`, String.raw`\/versions\/[^/]+\/${cliName}$/`],
  ]),
  ...r("apps/server/src/cli/update.ts", [
    ["access to pingdotgg/t3code.", `access to ${N4_BRAND.releaseRepository}.`],
  ]),
  ...r("apps/server/src/cli/service.ts", [
    [" `t3 up` also chooses how your other devices reach it.", ""],
  ]),
  ...r("apps/server/src/cloud/servicePreflight.ts", [
    [".local/bin/t3 ", `.local/bin/${cliName} `],
    ["which -a t3", `which -a ${cliName}`],
    [
      "install this exact CLI: \\`curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=${version} sh\\`.",
      `install this exact CLI: ${REPO_URL}/releases/tag/v\${version}.`,
    ],
  ]),
  ...r("packages/ssh/src/tunnel.ts", [
    [
      "with https://t3.codes/install.sh (T3CODE_VERSION=%s; T3CODE_RELEASE_BASE_URL selects a mirror).",
      `from ${REPO_URL}/releases/tag/v%s (T3CODE_RELEASE_BASE_URL selects a mirror).`,
    ],
  ]),
  ...r("apps/web/src/lib/bootError.ts", [
    [
      'ISSUE_URL = "https://github.com/pingdotgg/t3code/issues/new"',
      `ISSUE_URL = "${REPO_URL}/issues/new"`,
    ],
    // N4 has no triage command: upstream's files issues in T3 Code's repository.
    [
      `    element("div", {}, [
      element("p", {
        textContent:
          "Run this on the computer that runs T3 Code. Your agent can check the local logs and help you file a bug report.",
      }),
      element("div", { id: "boot-error-command" }, [command, copyCommand]),
    ]),
`,
      "",
    ],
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
    ["/Library/Application Support/T3Code/", "/Library/Application Support/N4Code/"],
    ["Program Files\\\\T3Code\\\\", "Program Files\\\\N4Code\\\\"],
    ['"/etc/t3code/policy.json"', `"/etc/${serviceName}/policy.json"`],
  ]),
  // The committer of stack rebases. `.invalid` can never be somebody's address or GitHub account.
  ...r("packages/source-control-github/src/server/githubStackRebase.ts", [
    ['"noreply@t3.codes"', `"noreply@${serviceName}.invalid"`],
  ]),
  // N4 has no T3 Connect, so nothing may suggest it.
  ...r("packages/client-runtime/src/webhookAddress.ts", [
    ['resolve(msg("Link this environment to T3 Connect for a public URL."))', "null"],
  ]),
  ...r("apps/server/src/cli/environment.ts", [
    ["its T3 Connect, Tailscale, LAN", "its Tailscale, LAN"],
  ]),
  ...r("apps/server/src/cli/auth.ts", [
    [
      " A T3 Connect device's session takes the device's trust and other sessions with it; if approval for new devices is off, the device can connect again on its own.",
      "",
    ],
  ]),
  ...r("apps/server/src/auth/McpOAuth.ts", [
    [
      '"Outside MCP clients get app.t3.codes thread links"',
      `"Outside MCP clients get ${urlScheme}:// thread links"`,
    ],
  ]),
];

// Files the stable pin does not have yet. Remove an entry once stable has the file, so that a later
// rename upstream fails the rebrand instead of being skipped.
const NEWER_THAN_STABLE: ReadonlySet<string> = new Set([
  "apps/desktop/src/window/DesktopFrontendPages.ts",
  "packages/client-runtime/src/githubStarPrompt.ts",
]);

// Upstream moved these strings since the stable pin: the old file, then the file that took them
// over. The old file's replacements apply only while the new file is missing. Remove an entry, and
// the old file's replacements, once stable has the new file.
const MOVED_SINCE_STABLE: ReadonlyMap<string, string> = new Map([
  [
    "apps/web/src/components/GitHubStarPrompt.tsx",
    "packages/client-runtime/src/githubStarPrompt.ts",
  ],
]);

/** The identity replacements that apply at this tree's pin, nightly or stable. */
export function pinReplacements(
  exists: (file: string) => boolean = (file) => NodeFS.existsSync(at(file)),
): ReadonlyArray<Replacement> {
  return IDENTITY_REPLACEMENTS.filter(({ file }) => {
    if (NEWER_THAN_STABLE.has(file)) return exists(file);
    const movedTo = MOVED_SINCE_STABLE.get(file);
    return movedTo === undefined || !exists(movedTo);
  });
}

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

// Command: the launcher's file name, the archive's executable and the archive's own name, which the
// CLI, the desktop app, the SSH runner and the release scripts must all agree on. Each root must
// match something; hints and prose go through renameDisplay.

const COMMAND_ROOTS = [
  "apps/desktop/src/app/DesktopCliCommand.ts",
  "apps/desktop/src/app/DesktopCliShim.ts",
  "apps/desktop/src/backend/DesktopBackendConfiguration.ts",
  "apps/desktop/src/wsl/DesktopWslEnvironment.ts",
  "apps/server/src/bin.ts",
  "apps/server/src/binCli.ts",
  "apps/server/src/cli",
  "apps/server/src/cliVersion.ts",
  "apps/server/src/cloud",
  "apps/server/src/serviceLauncher.ts",
  "packages/shared/src/cliRelease.ts",
  "packages/ssh/src/tunnel.ts",
  "scripts/build-cli-archive.ts",
  "scripts/build-desktop-artifact.ts",
  "scripts/smoke-cli-archive.ts",
];
const COMMAND_FILE_NAME = new RegExp(
  [
    "(?<=[\"'`/\\]])t3(?=(?:\\\\?\\.(?:exe|cmd))?[\"'`<)])",
    '(?<=["`])t3(?=-\\$(?:\\{(?:version|appVersion)\\}|T3_ARCHIVE_VERSION))',
    // The Linux archive's top-level directory.
    "(?<=`)t3(?=-linux-\\$\\{arch\\}`)",
    "(?<=command -v |\\[1m)t3\\b",
    "(?<= )t3(?=\\.cmd )",
  ].join("|"),
  "g",
);

export const renameCommandFiles = (text: string) => text.replaceAll(COMMAND_FILE_NAME, cliName);

function rewriteCommandFiles(): number {
  let changed = 0;
  for (const root of COMMAND_ROOTS) {
    const before = changed;
    for (const file of walk(root)) {
      const contents = read(file);
      const renamed = renameCommandFiles(contents);
      if (renamed === contents) continue;
      write(file, renamed);
      changed += 1;
    }
    if (changed === before) throw new Error(`rebrand: ${root} no longer names the t3 command`);
  }
  return changed;
}

// Display name: user-visible "T3 Code" and "T3" in everything a build ships.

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
  "apps/mobile/modules",
  "apps/mobile/app.config.ts",
  // The mobile app's catalogs hold this one's messages too.
  "apps/mobile-nitro/src",
  "apps/desktop/src",
  "apps/server/src",
  "native/browser-secret",
  "native/hyprland-snap-shot/src",
  "native/kde-snap-shot/src",
  "scripts/build-desktop-artifact.ts",
];
// Every package, so a provider or Git host upstream adds later is covered too.
const displayRoots = () => [
  ...DISPLAY_ROOTS,
  ...NodeFS.readdirSync(at("packages"))
    .filter((name) => !name.startsWith("n4-") && NodeFS.existsSync(at(`packages/${name}/src`)))
    .map((name) => `packages/${name}/src`),
];
// Where checkNoT3Name looks: wider than the roots above, to catch what they miss.
const SHIPPED_ROOTS = [
  "apps/desktop",
  "apps/mobile",
  "apps/server/src",
  "apps/web",
  "native",
  "packages",
];
const DISPLAY_EXTENSIONS = new Set([
  ".c",
  ".cjs",
  ".html",
  ".js",
  ".json",
  ".kt",
  ".mjs",
  ".nsh",
  ".plist",
  ".qml",
  ".rs",
  ".strings",
  ".svg",
  ".swift",
  ".ts",
  ".tsx",
  ".webmanifest",
  ".xml",
]);
const NATIVE_EXTENSIONS = new Set([".c", ".kt", ".qml", ".rs", ".swift"]);
const SKIPPED_DIRECTORIES = new Set([
  "build",
  "dist",
  "node_modules",
  "out",
  "target",
  "translations",
]);

function* walk(relative: string): Generator<string> {
  const stat = NodeFS.statSync(at(relative));
  if (stat.isFile()) {
    yield relative;
    return;
  }
  for (const entry of NodeFS.readdirSync(at(relative), { withFileTypes: true })) {
    if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const child = NodePath.posix.join(relative, entry.name);
    if (entry.isDirectory()) yield* walk(child);
    else if (DISPLAY_EXTENSIONS.has(NodePath.extname(entry.name)) && !/\.test\./.test(entry.name))
      yield child;
  }
}

// Upstream's `t3` command as source prose spells it: `t3`, "t3 pair", "t3@1.2.3", "to run t3.",
// <code>t3</code>. Identifiers, `"t3"` values, paths, t3.chat and branch prefixes stay.
const COMMAND_IN_SOURCE = new RegExp(
  [
    "(?<=`)t3(?=\\\\?`)",
    "(?<=>)t3(?=<)",
    "(?<![\\w./@:$\\\\-])t3(?=@[$\\d]| \\$\\{| (?!chat\\b|team\\b|or t3/)[a-z%-]| \\./)",
    "(?<=[A-Za-z] )t3(?! chat| team)(?=[.,]? [a-z(%]| [A-Z]|[.,]?[\"'`)]|[.,] )",
  ].join("|"),
  "g",
);

// The product name, wrapped across JSX lines or URL-encoded too. T3's GitHub app keeps its name.
const PRODUCT_NAME = /\bT3(\s+|%20)Code\b(?! for GitHub)/g;

// T3's own services and people, and the `t3_*` agent tools, which keep their names.
const NOT_N4 =
  "(?:Code for GitHub|Connect|Chat|Tools|[Tt]eam|[Aa]ccount|relay|feedback|capability|(?:MCP )?tools?)\\b";

// "T3" alone, for the app: "a T3 thread", "T3's browser", "Open T3", `"T3"`, <span>T3</span>.
// Workflow files' `T3` global (`T3.step`, `= T3;`, `T3: {`) and PowerShell's `-Namespace T3 -Name` stay.
const BARE_NAME = new RegExp(
  [
    `(?<![\\w.$@!/[\\\\-])T3(?=['’]s\\b|\\s+(?!${NOT_N4})[A-Za-z(]|[.,?]?["'\`](?!\\w))`,
    "(?<=[A-Za-z] )T3(?=[.,?:](?:\\s|$))",
    "(?<=>)T3(?=<)",
  ].join("|"),
  "g",
);

// Prose that tells the user what to set; the code's own `T3CODE_HOME` is set from it at startup.
const HOME_VARIABLE_IN_PROSE = /\bT3CODE_HOME(?= and pair| \(or --base-dir\)|\)\.)/g;

const CONNECT_HINT = " Link T3 Connect for a public URL.";

/** The app's name alone, for native code: there `t3` is a type or a variable, never the command. */
export const renameProduct = (text: string) =>
  text.replaceAll(PRODUCT_NAME, "N4$1Code").replaceAll(BARE_NAME, "N4");

export const renameDisplay = (text: string) =>
  renameProduct(text.replaceAll(CONNECT_HINT, ""))
    .replaceAll(HOME_VARIABLE_IN_PROSE, "N4CODE_HOME")
    .replaceAll("(~/.t3 by default)", `(~/${homeDirName} by default)`)
    .replaceAll("npx t3 ", `${cliName} `)
    // `up` sets up T3 Connect and LAN access; N4 pairs devices through its gateway instead.
    .replaceAll("`t3 up`", `\`${cliName} pair\``)
    .replaceAll(COMMAND_IN_SOURCE, cliName)
    .replaceAll(/(?<=\\n|\b)([Aa])(\s+)(?=`?(?:N4 |n4 |n4\.))/g, "$1n$2");

// Translations glue their own words to the command ("t3-Befehl"), and hold no code.
const COMMAND_IN_TRANSLATION = /(?<![\w./@:$-])t3(?![\w/:]|\.\w| chat| team)/g;

const PRODUCT_IN_TRANSLATION = /\bT3([ -])Code\b(?! for GitHub)/g;
// "T3-Threads", "T3 スレッド", "T3s": the app, whatever word follows it.
const BARE_IN_TRANSLATION = /\bT3(?=s?\b)(?![ -](?:Code for GitHub|Connect|Chat|Tools))/g;
const T3_OWN = new RegExp(`\\bT3 (?!Connect|Chat|Tools)${NOT_N4}`);

/** `english` is the message's renamed English: where it still names T3's team, so does the rest. */
export const renameTranslation = (text: string, english = "") => {
  const named = text
    .replaceAll(PRODUCT_IN_TRANSLATION, "N4$1Code")
    .replaceAll("T3CODE_HOME", "N4CODE_HOME")
    .replaceAll("npx t3 ", `${cliName} `);
  const renamed = T3_OWN.test(english) ? named : named.replaceAll(BARE_IN_TRANSLATION, "N4");
  // The branch prefix setting's example ("t3 or t3/ gives t3/add-search") is not the command.
  return renamed.includes("t3/") ? renamed : renamed.replaceAll(COMMAND_IN_TRANSLATION, cliName);
};

/** Drops the sentence that translates CONNECT_HINT, always the last one. */
const withoutConnectHint = (text: string) =>
  text.replace(/(?<=[.。])\s*[^.。]*T3 Connect[^.。]*[.。]?\s*$/, "");

function rewriteDisplayNames(): number {
  let changed = 0;
  for (const root of displayRoots()) {
    for (const file of walk(root)) {
      const before = read(file);
      const after = NATIVE_EXTENSIONS.has(NodePath.extname(file))
        ? renameProduct(before)
        : renameDisplay(before);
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

const renameDeep = (value: unknown, rename: (text: string) => string): unknown =>
  typeof value === "string"
    ? rename(value)
    : Array.isArray(value)
      ? value.map((item) => renameDeep(item, rename))
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, renameDeep(item, rename)]),
          )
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
    const renamed = JSON.stringify(renameDeep(english, renameDisplay));
    if (translation === undefined || JSON.stringify(translation) === JSON.stringify(english))
      continue;
    if (!translatedByRenamedEnglish.has(renamed))
      translatedByRenamedEnglish.set(
        renamed,
        JSON.stringify(english).includes(CONNECT_HINT)
          ? renameDeep(translation, withoutConnectHint)
          : translation,
      );
  }
  const result: Catalog = {};
  for (const [key, english] of Object.entries(input.englishAfter)) {
    const translation =
      key in input.localeBefore
        ? input.localeBefore[key]
        : translatedByRenamedEnglish.get(JSON.stringify(english));
    const englishText = JSON.stringify(english);
    result[key] =
      translation === undefined
        ? english
        : renameDeep(translation, (text) => renameTranslation(text, englishText));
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

// Last check: a file type, folder or wording the rules above miss fails the build by name.

const PRODUCT_LEFT = /\bT3(?:\s+|%20|-)Code\b(?! for GitHub)/;
const COMMENT = /^\s*(?:\/\/|\/?\*|#|<!--)/;
const BARE_LEFT = new RegExp(`\\bT3\\b(?![ -]${NOT_N4})`);
// Written by writeLinuxMetainfo, and naming T3 Code on purpose.
const NAMES_T3_CODE = /^packages\/n4-|\/src\/n4\/|\.metainfo\.xml$/;

export function findT3Names(text: string, what: "source" | "catalog"): ReadonlyArray<string> {
  return text
    .split("\n")
    .filter(
      (line) =>
        !COMMENT.test(line) &&
        (PRODUCT_LEFT.test(line) || (what === "catalog" && BARE_LEFT.test(line))),
    )
    .map((line) => line.trim().slice(0, 160));
}

function checkNoT3Name(): void {
  const left: string[] = [];
  for (const root of SHIPPED_ROOTS) {
    for (const file of walk(root)) {
      if (NAMES_T3_CODE.test(file)) continue;
      for (const line of findT3Names(read(file), "source")) left.push(`${file}: ${line}`);
    }
  }
  for (const app of CATALOG_APPS) {
    for (const [name, catalog] of readCatalogs(app)) {
      const text = JSON.stringify(catalog, null, 2);
      for (const line of findT3Names(text, name === "en.json" ? "catalog" : "source"))
        left.push(`${app} ${name}: ${line}`);
    }
  }
  if (left.length > 0) {
    throw new Error(
      `rebrand: T3's name is left in ${left.length} places:\n  ${left.slice(0, 40).join("\n  ")}`,
    );
  }
}

// Art: upstream's mark is one SVG path reused by wordmarks, widgets, slides, DMG backgrounds and Icon
// Composer layers. The N4 mark is drawn in the same box, so swapping the path rebrands them all.

// Android vector drawables spell the same path with commas.
const T3_MARK_PATH = /M33\.4509[ ,]93V47\.56H15\.5309V37H64\.3309[^"'`\\]*/g;
// Every copy in these is swapped, wherever upstream moves it.
const MARK_ROOTS = [...SHIPPED_ROOTS, "assets"];
// Where a copy must be found, so that a mark upstream redraws fails the build.
const MARK_PLACES = [
  "apps/desktop/resources/dmg/dmg-background-latest.svg",
  "apps/desktop/resources/dmg/dmg-background-nightly.svg",
  "apps/mobile/assets/widget/",
  "apps/mobile/modules/t3-agent-notifications/",
  "apps/mobile/src/components/",
  "apps/web/src/components/",
  "assets/dev/app-icon.icon/",
  "assets/nightly/app-icon.icon/",
  "assets/prod/app-icon.icon/",
  "assets/prod/logo.svg",
];

export const replaceMark = (text: string, markPath: string) =>
  text.replaceAll(T3_MARK_PATH, markPath);

export function readN4MarkPath(): string {
  const match = read("n4/assets/n4-mark.svg").match(/ d="([^"]+)"/);
  if (!match?.[1]) throw new Error("rebrand: n4/assets/n4-mark.svg has no path");
  return match[1];
}

function replaceMarkPaths(markPath: string): number {
  const changed: string[] = [];
  for (const root of MARK_ROOTS) {
    for (const file of walk(root)) {
      const before = read(file);
      const after = replaceMark(before, markPath);
      if (after === before) continue;
      write(file, after);
      changed.push(file);
    }
  }
  for (const place of MARK_PLACES) {
    if (!changed.some((file) => file.startsWith(place)))
      throw new Error(`rebrand: ${place} no longer contains the T3 mark path`);
  }
  return changed.length;
}

// The phones' Wrapped story is the web app's, prebuilt into one JSON file with its translations by
// key. Rebuild it from the renamed sources and catalogs, or its text would lose its translations.
const WRAPPED_BUNDLE = "apps/mobile/src/features/wrapped/wrappedWebBundle.generated.json";

function rebuildWrappedBundle(): void {
  if (!NodeFS.existsSync(at(WRAPPED_BUNDLE))) return; // Upstream before v0.1.18.
  NodeChildProcess.execFileSync(process.execPath, ["scripts/generate-mobile-wrapped.ts"], {
    cwd: ROOT,
    stdio: "inherit",
  });
}

function writeLinuxMetainfo(): void {
  NodeFS.rmSync(at("apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml"));
  write(
    `apps/desktop/resources/linux/${appId}.metainfo.xml`,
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
  console.log(`rebrand: renamed the command in ${rewriteCommandFiles()} files`);
  applyReplacements(pinReplacements(), { read, write });
  console.log(`rebrand: ${IDENTITY_REPLACEMENTS.length} identity replacements`);
  console.log(`rebrand: renamed ${T3_NAME} in ${rewriteDisplayNames()} files`);
  rekeyCatalogs(catalogsBefore);
  console.log(`rebrand: rekeyed catalogs in ${CATALOG_APPS.join(", ")}`);
  const markPath = readN4MarkPath();
  console.log(`rebrand: swapped the mark in ${replaceMarkPaths(markPath)} files`);
  rebuildWrappedBundle();
  console.log(`rebrand: rendered ${await renderIcons(markPath)} icons`);
  writeLinuxMetainfo();
  checkNoT3Name();
}

if (import.meta.main) await main();
