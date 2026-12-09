import { N4_BUILD_BAKED } from "./baked.ts";

export { N4_BRAND } from "./brand.ts";

type Env = Readonly<Record<string, string | undefined>>;

const processEnv = (): Env | undefined =>
  typeof process === "undefined" ? undefined : (process.env as Env | undefined);

export function isN4Build(env: Env | undefined = processEnv()): boolean {
  return N4_BUILD_BAKED || env?.N4_BUILD === "1" || env?.N4_BUILD === "true";
}

export const N4_UNOFFICIAL_NOTICE =
  "N4 Code is an unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.";

interface ListenConfig {
  readonly host: string | undefined;
  readonly privateNetworkOnly?: boolean | undefined;
  readonly tailscaleServeEnabled: boolean;
}

/** N4 servers listen on loopback only; remote clients come in through the Noise gateway. */
export function n4LoopbackConfig<C extends ListenConfig>(config: C): C {
  const { privateNetworkOnly: _privateNetworkOnly, ...rest } = config;
  return { ...rest, host: "127.0.0.1", tailscaleServeEnabled: false } as C;
}
