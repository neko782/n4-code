type Env = Readonly<Record<string, string | undefined>>;
type Plugin = string | [string, ...unknown[]] | readonly unknown[];
// The slice of ExpoConfig this touches; scripts/ does not depend on expo.
interface ExpoConfigLike {
  readonly owner?: string;
  readonly version?: string;
  readonly updates?: object;
  readonly ios?: object & { readonly associatedDomains?: unknown };
  readonly android?: object & {
    readonly googleServicesFile?: unknown;
    readonly intentFilters?: unknown;
    readonly permissions?: ReadonlyArray<string>;
  };
  readonly plugins?: ReadonlyArray<Plugin>;
  readonly extra?: Readonly<Record<string, unknown>>;
}

const pluginName = (plugin: Plugin) => (Array.isArray(plugin) ? plugin[0] : plugin);

export const N4_INERT_EAS_PROJECT_ID = "00000000-0000-0000-0000-000000000000";

// Plugins that only exist to reach T3 services (Clerk sign-in).
const CLOUD_PLUGINS = new Set(["@clerk/expo"]);

/**
 * N4 builds drop everything in the Expo config that reaches T3 services: EAS updates and
 * project, Observe, Clerk, Firebase, push entitlements, and app.t3.codes universal links. CI's
 * N4_VERSION and N4_BUILD_NUMBER (n4-code tools/release.ts) set the versions the in-app update
 * check and SideStore compare, and Android may hand downloaded updates to the system installer.
 */
export function withN4MobileConfig<C extends ExpoConfigLike>(config: C, env: Env = process.env): C {
  // Expo loads this outside the workspace graph, so read the flag directly; N4 CI sets it.
  const flag = process.env.N4_BUILD ?? env.N4_BUILD;
  if (flag !== "1" && flag !== "true") return config;

  const { googleServicesFile: _firebase, intentFilters: _links, ...android } = config.android ?? {};
  const { associatedDomains: _domains, ...ios } = config.ios ?? {};
  const plugins = (config.plugins ?? [])
    .filter((plugin) => !CLOUD_PLUGINS.has(pluginName(plugin) as string))
    .map((plugin) =>
      Array.isArray(plugin) && plugin[0] === "expo-widgets"
        ? [plugin[0], { ...(plugin[1] as object), enablePushNotifications: false }]
        : plugin,
    );
  const { owner: _owner, updates: _updates, ...rest } = config;
  const n4Version = process.env.N4_VERSION ?? env.N4_VERSION;
  const buildNumber = process.env.N4_BUILD_NUMBER ?? env.N4_BUILD_NUMBER;
  const versions =
    n4Version && buildNumber
      ? {
          // iOS needs a numeric CFBundleShortVersionString; the full version lives in extra.
          version: n4Version.replace(/[-+].*$/, ""),
          ios: { buildNumber },
          android: { versionCode: Number(buildNumber) },
        }
      : { version: config.version, ios: {}, android: {} };
  const {
    eas: _eas,
    clerk: _clerk,
    relay: _relay,
    observability: _observability,
    ...extra
  } = config.extra ?? {};

  return {
    ...(rest as C),
    version: versions.version,
    updates: { enabled: false },
    ios: { ...ios, ...versions.ios },
    android: {
      ...android,
      ...versions.android,
      permissions: [...(android.permissions ?? []), "android.permission.REQUEST_INSTALL_PACKAGES"],
    },
    // Expo runs entitlement mods last-registered first, so this one goes first to run after
    // every plugin that adds push or Sign in with Apple.
    plugins: ["./plugins/n4WithoutIosPushEntitlements.cjs", ...plugins],
    extra: {
      ...Object.fromEntries(
        Object.entries(extra).filter(([key]) => !key.startsWith("EXPO_PUBLIC_CLERK_")),
      ),
      // expo-observe's native module refuses to start without a project id. This one is not an
      // EAS project, and its endpoint never resolves (RFC 6761), so nothing is ever sent.
      eas: {
        projectId: N4_INERT_EAS_PROJECT_ID,
        observe: { endpointUrl: "https://observe.invalid" },
      },
      n4Build: true,
      ...(n4Version ? { n4Version } : {}),
    },
  };
}
