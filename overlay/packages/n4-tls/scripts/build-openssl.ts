#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalConsole:off - A one-shot build step; plain Node keeps it easy to audit.
// Static OpenSSL from the pinned official release: `node scripts/build-openssl.ts <target>...`
// into out/openssl/<target>. Android needs ANDROID_NDK_ROOT; Windows runs in a VS developer shell.
// `wasm32` (the web app) needs Emscripten's emcc on PATH; scripts/build-wasm.ts links it.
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
    configure: "iossimulator-arm64-xcrun",
    flags: ["-mios-simulator-version-min=15.1"],
  },
  "iossim-x64": {
    configure: "iossimulator-x86_64-xcrun",
    flags: ["-mios-simulator-version-min=15.1"],
  },
  // Seeds only from getentropy(), which is the browser's crypto.getRandomValues.
  wasm32: {
    configure: "linux-generic32",
    flags: ["no-asm", "no-threads", "--with-rand-seed=getrandom"],
  },
};

// Providers are linked in and no config file is ever read.
const BASE_OPTIONS = [
  "no-shared",
  "no-module",
  "no-tests",
  "no-docs",
  "no-legacy",
  "no-engine",
  "no-comp",
  "no-ssl3",
  "no-tls1",
  "no-tls1_1",
  "no-dtls",
  "no-autoload-config",
  // Compiled in as a default path; N4 never reads it, and a fixed value keeps builds reproducible.
  "--openssldir=/nonexistent/n4-openssl",
];

// The libraries the apps link: only what a TLS 1.3 PSK channel needs. The CLI keeps BASE_OPTIONS,
// since s_client/s_server need sockets and the policy tests offer TLS 1.2 to be refused.
const OPTIONS = [
  ...BASE_OPTIONS,
  "no-apps",
  "no-quic",
  "no-tls1_2",
  "no-sock",
  "no-srp",
  "no-srtp",
  "no-ct",
  "no-ocsp",
  "no-cms",
  "no-cmp",
  "no-ts",
  "no-http",
  "no-ui-console",
  "no-async",
  "no-dso",
  "no-ec2m",
  "no-dsa",
  "no-dh",
  "no-sm2",
  "no-sm3",
  "no-sm4",
  "no-deprecated",
];

const HARDENING = {
  unix: ["-fstack-protector-strong", "-D_FORTIFY_SOURCE=2"],
  windows: ["-guard:cf", "-Qspectre"],
};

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

const emscriptenEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  CC: "emcc",
  AR: "emar",
  RANLIB: "emranlib",
});

/** Everything that shapes a build, so changing any of it rebuilds the cached copy. */
const buildStamp = (configureArgs: ReadonlyArray<string>, makeTargets: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([OPENSSL_VERSION, OPENSSL_SHA256, configureArgs, makeTargets]))
    .digest("hex");

const stampFile = (out: string) => NodePath.join(out, "BUILD");

const isBuilt = (out: string, stamp: string) =>
  NodeFS.existsSync(stampFile(out)) && NodeFS.readFileSync(stampFile(out), "utf8").trim() === stamp;

function configureArgs(target: string, out: string, options: ReadonlyArray<string>): string[] {
  const spec = TARGETS[target];
  if (!spec) throw new Error(`Unknown target ${target}. Known: ${Object.keys(TARGETS).join(" ")}`);
  const windows = target.startsWith("win32");
  const flags = windows ? HARDENING.windows : ["-fPIC", "-fvisibility=hidden", ...HARDENING.unix];
  return [spec.configure, ...options, ...flags, ...(spec.flags ?? []), `--prefix=${out}`];
}

export async function buildOpenssl(target: string): Promise<string> {
  const out = opensslDir(target);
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
  await configureAndMake(target, out, BASE_OPTIONS, ["build_programs"], (work) => {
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
  const args = configureArgs(target, out, options);
  const stamp = buildStamp(args, makeTargets);
  if (isBuilt(out, stamp)) return;
  NodeFS.rmSync(out, { recursive: true, force: true });
  const tarball = await source();
  const work = NodePath.join(packageDir, "out", "openssl-src", NodePath.basename(out), target);
  NodeFS.rmSync(work, { recursive: true, force: true });
  NodeFS.mkdirSync(work, { recursive: true });
  NodeChildProcess.execFileSync("tar", ["-xzf", tarball, "-C", work, "--strip-components=1"], {
    stdio: "inherit",
  });

  const windows = target.startsWith("win32");
  const env = target.startsWith("android")
    ? androidEnv()
    : target === "wasm32"
      ? emscriptenEnv()
      : process.env;
  NodeChildProcess.execFileSync("perl", ["Configure", ...args], {
    cwd: work,
    env,
    stdio: "inherit",
  });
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
  NodeFS.writeFileSync(stampFile(out), `${stamp}\n`);
  NodeFS.rmSync(work, { recursive: true, force: true });
}

/**
 * N4TlsNative.xcframework for the iOS module (N4Tls.podspec): n4tls.c pre-linked with libssl and
 * libcrypto into one object per slice that exports only `_n4tls_*`, so OpenSSL's symbols can't
 * clash with another copy in the app. macOS only.
 */
export async function buildIosXcframework(): Promise<string> {
  const out = NodePath.join(packageDir, "out", "openssl", "N4TlsNative.xcframework");
  const work = NodePath.join(packageDir, "out", "n4tls-xcframework");
  NodeFS.rmSync(work, { recursive: true, force: true });
  NodeFS.mkdirSync(work, { recursive: true });
  const nativeDir = NodePath.join(packageDir, "native");
  const exportsFile = NodePath.join(work, "exports.txt");
  NodeFS.writeFileSync(exportsFile, "_n4tls_*\n");
  const headers = NodePath.join(work, "include");
  NodeFS.mkdirSync(headers);
  NodeFS.copyFileSync(NodePath.join(nativeDir, "n4tls.h"), NodePath.join(headers, "n4tls.h"));

  const slice = async (target: string, sdk: string, arch: string) => {
    const openssl = await buildOpenssl(target);
    const run = (tool: string, args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("xcrun", ["-sdk", sdk, tool, ...args], { stdio: "inherit" });
    const object = NodePath.join(work, `${target}-n4tls.o`);
    const minVersion = (TARGETS[target]?.flags ?? []).filter((flag) => flag.startsWith("-m"));
    run("clang", [
      "-arch",
      arch,
      ...minVersion,
      "-O2",
      "-fstack-protector-strong",
      "-D_FORTIFY_SOURCE=2",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-I",
      NodePath.join(openssl, "include"),
      "-c",
      NodePath.join(nativeDir, "n4tls.c"),
      "-o",
      object,
    ]);
    const linked = NodePath.join(work, `${target}-linked.o`);
    run("ld", [
      "-r",
      "-arch",
      arch,
      "-exported_symbols_list",
      exportsFile,
      object,
      NodePath.join(openssl, "lib", "libssl.a"),
      NodePath.join(openssl, "lib", "libcrypto.a"),
      "-o",
      linked,
    ]);
    // CocoaPods wants the same file name in every slice. Not libn4tls.a: macOS ignores case, so
    // the linker would find the pod's own libN4Tls.a instead.
    const library = NodePath.join(work, target, "libn4tls_native.a");
    NodeFS.mkdirSync(NodePath.dirname(library));
    run("libtool", ["-static", "-o", library, linked]);
    return library;
  };

  const deviceLib = await slice("ios-arm64", "iphoneos", "arm64");
  const simulatorLib = NodePath.join(work, "simulator", "libn4tls_native.a");
  NodeFS.mkdirSync(NodePath.dirname(simulatorLib));
  NodeChildProcess.execFileSync("lipo", [
    "-create",
    await slice("iossim-arm64", "iphonesimulator", "arm64"),
    await slice("iossim-x64", "iphonesimulator", "x86_64"),
    "-output",
    simulatorLib,
  ]);
  NodeFS.rmSync(out, { recursive: true, force: true });
  NodeChildProcess.execFileSync("xcodebuild", [
    "-create-xcframework",
    "-library",
    deviceLib,
    "-headers",
    headers,
    "-library",
    simulatorLib,
    "-headers",
    headers,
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
