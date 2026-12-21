import { N4_BUILD_BAKED } from "./baked.ts";
import { N4_BRAND } from "./brand.ts";

export { N4_BRAND };

type Env = Readonly<Record<string, string | undefined>>;

// Declared here so packages without Node's types (browser and mobile clients) can import this.
declare const process: { readonly env?: Env } | undefined;

const processEnv = (): Env | undefined =>
  typeof process === "undefined" ? undefined : process.env;

export function isN4Build(env: Env | undefined = processEnv()): boolean {
  return N4_BUILD_BAKED || env?.N4_BUILD === "1" || env?.N4_BUILD === "true";
}

export const N4_UNOFFICIAL_NOTICE =
  "N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.";

/** The home folder name on machines N4 reaches over SSH: `.n4` in N4 builds, else upstream's. */
export const remoteHomeDirName = (upstream: string): string =>
  isN4Build() ? N4_BRAND.homeDirName : upstream;

/** The scripts of packages/ssh and the device host that run on a remote machine, moved to N4's home folder in N4 builds. */
export const remoteHomeScript = (script: string): string =>
  isN4Build()
    ? script
        .replaceAll("$HOME/.t3", `$HOME/${N4_BRAND.homeDirName}`)
        .replaceAll("readlink .t3", `readlink ${N4_BRAND.homeDirName}`)
        .replaceAll(/(os\.homedir\(\), )(["'])\.t3\2/g, `$1$2${N4_BRAND.homeDirName}$2`)
    : script;

interface ListenConfig {
  readonly host: string | undefined;
  readonly privateNetworkOnly?: boolean | undefined;
  readonly tailscaleServeEnabled: boolean;
}

/** N4 servers listen on loopback only; remote clients come in through the TLS gateway. */
export function n4LoopbackConfig<C extends ListenConfig>(config: C): C {
  const { privateNetworkOnly: _privateNetworkOnly, ...rest } = config;
  return { ...rest, host: "127.0.0.1", tailscaleServeEnabled: false } as C;
}
