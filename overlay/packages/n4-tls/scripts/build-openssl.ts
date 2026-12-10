#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalConsole:off - A one-shot build step; plain Node keeps it easy to audit.
// Static OpenSSL from the pinned official release: `node scripts/build-openssl.ts <target>...`
// into out/openssl/<target>. Android needs ANDROID_NDK_ROOT; Windows runs in a VS developer shell.
// `cli` builds this host's `openssl` command from the same source into out/openssl-cli/bin, for
// the s_client/s_server policy tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const OPENSSL_VERSION = "3.5.10";
// From the release's .sha256 asset, checked against openssl.org's copy.
const OPENSSL_SHA256 = "809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03";
const URL = `https://github.com/openssl/openssl/releases/download/openssl-${OPENSSL_VERSION}/openssl-${OPENSSL_VERSION}.tar.gz`;
const ANDROID_API = "24";

const TARGETS: Record<string, { configure: string; flags?: string[] }> = {
  "linux-x64": { configure: "linux-x86_64" },
  "linux-arm64": { configure: "linux-aarch64" },
  "darwin-arm64": { configure: "darwin64-arm64-cc", flags: ["-mmacosx-version-min=11.0"] },
  "darwin-x64": { configure: "darwin64-x86_64-cc", flags: ["-mmacosx-version-min=11.0"] },
  // no-asm: avoids a NASM dependency on Windows runners. no-shared already builds with /MT,
  // node-gyp's static CRT.
  "win32-x64": { configure: "VC-WIN64A", flags: ["no-asm"] },
  "win32-arm64": { configure: "VC-WIN64-ARM", flags: ["no-asm"] },
  "android-arm64": { configure: "android-arm64", flags: [`-D__ANDROID_API__=${ANDROID_API}`] },
  "android-arm": { configure: "android-arm", flags: [`-D__ANDROID_API__=${ANDROID_API}`] },
  "android-x64": { configure: "android-x86_64", flags: [`-D__ANDROID_API__=${ANDROID_API}`] },
  "android-x86": { configure: "android-x86", flags: [`-D__ANDROID_API__=${ANDROID_API}`] },
  "ios-arm64": { configure: "ios64-xcrun", flags: ["-mios-version-min=15.1"] },
  "iossim-arm64": {
    configure: "iossimulator-xcrun",
    flags: ["-arch", "arm64", "-mios-simulator-version-min=15.1"],
  },
  "iossim-x64": {
    configure: "iossimulator-xcrun",
    flags: ["-arch", "x86_64", "-mios-simulator-version-min=15.1"],
  },
};

// Only what TLS 1.3 needs; providers are linked in and no config file is ever read.
const OPTIONS = [
  "no-shared",
  "no-module",
  "no-tests",
  "no-docs",
  "no-apps",
  "no-legacy",
  "no-engine",
  "no-comp",
  "no-ssl3",
  "no-tls1",
  "no-tls1_1",
  "no-dtls",
  "no-autoload-config",
];

const packageDir = NodePath.resolve(import.meta.dirname, "..");

export function opensslDir(target: string): string {
  return NodePath.join(packageDir, "out", "openssl", target);
}

async function source(): Promise<string> {
  const tarball = NodePath.join(packageDir, "out", `openssl-${OPENSSL_VERSION}.tar.gz`);
  if (!NodeFS.existsSync(tarball)) {
    NodeFS.mkdirSync(NodePath.dirname(tarball), { recursive: true });
    const response = await fetch(URL);
    if (!response.ok) throw new Error(`OpenSSL download failed: ${response.status}`);
    NodeFS.writeFileSync(tarball, new Uint8Array(await response.arrayBuffer()));
  }
  const digest = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(tarball)).digest("hex");
  if (digest !== OPENSSL_SHA256) {
    NodeFS.rmSync(tarball);
    throw new Error(`OpenSSL tarball hash mismatch: ${digest}`);
  }
  return tarball;
}

function androidEnv(): NodeJS.ProcessEnv {
  const ndk = process.env.ANDROID_NDK_ROOT ?? process.env.ANDROID_NDK_HOME;
  if (!ndk) throw new Error("Set ANDROID_NDK_ROOT to build OpenSSL for Android.");
  const prebuilt = NodePath.join(ndk, "toolchains", "llvm", "prebuilt");
  const host = NodeFS.readdirSync(prebuilt)[0];
  if (!host) throw new Error(`No NDK toolchain under ${prebuilt}`);
  return {
    ...process.env,
    ANDROID_NDK_ROOT: ndk,
    PATH: `${NodePath.join(prebuilt, host, "bin")}${NodePath.delimiter}${process.env.PATH}`,
  };
}

const isBuilt = (out: string) => {
  const stamp = NodePath.join(out, "VERSION");
  return NodeFS.existsSync(stamp) && NodeFS.readFileSync(stamp, "utf8").trim() === OPENSSL_VERSION;
};

export async function buildOpenssl(target: string): Promise<string> {
  const out = opensslDir(target);
  if (isBuilt(out)) return out;
  await configureAndMake(target, out, OPTIONS, ["build_libs"], (work, env) => {
    NodeChildProcess.execFileSync(target.startsWith("win32") ? "nmake" : "make", ["install_dev"], {
      cwd: work,
      env,
      stdio: "inherit",
    });
    // install_dev uses lib64 on some Linux hosts; callers expect lib.
    const lib64 = NodePath.join(out, "lib64");
    if (NodeFS.existsSync(lib64) && !NodeFS.existsSync(NodePath.join(out, "lib"))) {
      NodeFS.renameSync(lib64, NodePath.join(out, "lib"));
    }
  });
  return out;
}

export const opensslCliPath = (): string =>
  NodePath.join(packageDir, "out", "openssl-cli", "bin", "openssl");

/** The `openssl` command for this host, built from the pinned source with N4's options. */
export async function buildOpensslCli(): Promise<string> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- A build script with no Effect runtime.
  const target = `${process.platform}-${process.arch}`;
  const out = NodePath.dirname(NodePath.dirname(opensslCliPath()));
  if (isBuilt(out)) return opensslCliPath();
  const options = OPTIONS.filter((option) => option !== "no-apps");
  await configureAndMake(target, out, options, ["build_programs"], (work) => {
    NodeFS.mkdirSync(NodePath.dirname(opensslCliPath()), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(work, "apps", "openssl"), opensslCliPath());
  });
  return opensslCliPath();
}

async function configureAndMake(
  target: string,
  out: string,
  options: ReadonlyArray<string>,
  makeTargets: ReadonlyArray<string>,
  install: (work: string, env: NodeJS.ProcessEnv) => void,
): Promise<void> {
  const spec = TARGETS[target];
  if (!spec) throw new Error(`Unknown target ${target}. Known: ${Object.keys(TARGETS).join(" ")}`);
  const tarball = await source();
  const work = NodePath.join(packageDir, "out", "openssl-src", NodePath.basename(out), target);
  NodeFS.rmSync(work, { recursive: true, force: true });
  NodeFS.mkdirSync(work, { recursive: true });
  NodeChildProcess.execFileSync("tar", ["-xzf", tarball, "-C", work, "--strip-components=1"], {
    stdio: "inherit",
  });

  const windows = target.startsWith("win32");
  const env = target.startsWith("android") ? androidEnv() : process.env;
  const hidden = windows ? [] : ["-fPIC", "-fvisibility=hidden"];
  NodeChildProcess.execFileSync(
    "perl",
    ["Configure", spec.configure, ...options, ...hidden, ...(spec.flags ?? []), `--prefix=${out}`],
    { cwd: work, env, stdio: "inherit" },
  );
  const make = windows ? "nmake" : "make";
  const jobs = windows
    ? []
    : [`-j${Math.max(2, (await import("node:os")).availableParallelism())}`];
  NodeChildProcess.execFileSync(make, [...jobs, ...makeTargets], {
    cwd: work,
    env,
    stdio: "inherit",
  });
  install(work, env);
  NodeFS.writeFileSync(NodePath.join(out, "VERSION"), `${OPENSSL_VERSION}\n`);
  NodeFS.rmSync(work, { recursive: true, force: true });
}

/**
 * OpenSSL.xcframework for the iOS module (N4Tls.podspec): libssl and libcrypto merged into one
 * static library per platform, device and simulator. macOS only.
 */
export async function buildIosXcframework(): Promise<string> {
  const out = NodePath.join(packageDir, "out", "openssl", "OpenSSL.xcframework");
  const device = await buildOpenssl("ios-arm64");
  const simulators = [await buildOpenssl("iossim-arm64"), await buildOpenssl("iossim-x64")];
  const work = NodePath.join(packageDir, "out", "openssl-xcframework");
  NodeFS.rmSync(work, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.join(work, "simulator"), { recursive: true });
  const merge = (dir: string, into: string) =>
    NodeChildProcess.execFileSync("libtool", [
      "-static",
      "-o",
      into,
      NodePath.join(dir, "lib", "libssl.a"),
      NodePath.join(dir, "lib", "libcrypto.a"),
    ]);
  const deviceLib = NodePath.join(work, "libopenssl-device.a");
  merge(device, deviceLib);
  const simulatorParts = simulators.map((dir, index) => {
    const part = NodePath.join(work, `libopenssl-sim-${index}.a`);
    merge(dir, part);
    return part;
  });
  const simulatorLib = NodePath.join(work, "simulator", "libopenssl.a");
  NodeChildProcess.execFileSync("lipo", ["-create", ...simulatorParts, "-output", simulatorLib]);
  NodeFS.rmSync(out, { recursive: true, force: true });
  NodeChildProcess.execFileSync("xcodebuild", [
    "-create-xcframework",
    "-library",
    deviceLib,
    "-headers",
    NodePath.join(device, "include"),
    "-library",
    simulatorLib,
    "-headers",
    NodePath.join(simulators[0]!, "include"),
    "-output",
    out,
  ]);
  NodeFS.rmSync(work, { recursive: true, force: true });
  return out;
}

if (import.meta.main) {
  const targets = process.argv.slice(2);
  if (targets.length === 0) {
    console.error(
      `usage: build-openssl.ts <${[...Object.keys(TARGETS), "ios-xcframework", "cli"].join("|")}>...`,
    );
    process.exit(2);
  }
  for (const target of targets) {
    console.log(
      target === "ios-xcframework"
        ? await buildIosXcframework()
        : target === "cli"
          ? await buildOpensslCli()
          : await buildOpenssl(target),
    );
  }
}
