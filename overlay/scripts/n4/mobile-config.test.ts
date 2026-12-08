import { describe, expect, it } from "vite-plus/test";

import { withN4MobileConfig } from "./mobile-config.ts";

const upstream = {
  owner: "pingdotgg",
  updates: { enabled: true, url: "https://u.expo.dev/x" },
  ios: { bundleIdentifier: "a", associatedDomains: ["applinks:app.t3.codes"] },
  android: { package: "a", googleServicesFile: "g.json", intentFilters: [{}] },
  plugins: [
    "expo-sqlite",
    ["@clerk/expo", {}],
    ["expo-widgets", { enablePushNotifications: true }],
  ],
  extra: {
    eas: { projectId: "x" },
    clerk: { publishableKey: "pk" },
    relay: { url: "https://relay" },
    observability: {},
    EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: "id",
    appVariant: "production",
  },
};

describe("withN4MobileConfig", () => {
  it("leaves upstream builds alone", () => {
    expect(withN4MobileConfig(upstream, {})).toBe(upstream);
  });

  it("strips every T3 service from N4 builds", () => {
    const config = withN4MobileConfig(upstream, { N4_BUILD: "1" });
    const text = JSON.stringify(config);
    for (const needle of ["pingdotgg", "u.expo.dev", "app.t3.codes", "g.json", "@clerk", "relay"]) {
      expect(text).not.toContain(needle);
    }
    expect(config.updates).toEqual({ enabled: false });
    expect(config.extra).toEqual({ appVariant: "production", n4Build: true });
    expect(config.plugins).toContainEqual(["expo-widgets", { enablePushNotifications: false }]);
  });
});
