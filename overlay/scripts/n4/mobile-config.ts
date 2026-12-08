type Env = Readonly<Record<string, string | undefined>>;
type Plugin = string | [string, ...unknown[]] | readonly unknown[];
// The slice of ExpoConfig this touches; scripts/ does not depend on expo.
interface ExpoConfigLike {
  readonly owner?: string;
  readonly updates?: object;
  readonly ios?: object & { readonly associatedDomains?: unknown };
  readonly android?: object & {
    readonly googleServicesFile?: unknown;
    readonly intentFilters?: unknown;
  };
  readonly plugins?: ReadonlyArray<Plugin>;
  readonly extra?: Readonly<Record<string, unknown>>;
}

const pluginName = (plugin: Plugin) => (Array.isArray(plugin) ? plugin[0] : plugin);

// Plugins that only exist to reach T3 services (Clerk sign-in).
const CLOUD_PLUGINS = new Set(["@clerk/expo"]);

/**
 * N4 builds drop everything in the Expo config that reaches T3 services: EAS updates and
 * project, Observe, Clerk, Firebase, push entitlements, and app.t3.codes universal links.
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
  const {
    eas: _eas,
    clerk: _clerk,
    relay: _relay,
    observability: _observability,
    ...extra
  } = config.extra ?? {};

  return {
    ...(rest as C),
    updates: { enabled: false },
    ios,
    android,
    plugins: [...plugins, "./plugins/n4WithoutIosPushEntitlements.cjs"],
    extra: {
      ...Object.fromEntries(
        Object.entries(extra).filter(([key]) => !key.startsWith("EXPO_PUBLIC_CLERK_")),
      ),
      n4Build: true,
    },
  };
}
