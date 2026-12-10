import { describe, expect, it } from "vite-plus/test";

import { N4_INERT_EAS_PROJECT_ID, withN4MobileConfig } from "./mobile-config.ts";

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
    expect(config.extra).toEqual({
      appVariant: "production",
      eas: {
        projectId: N4_INERT_EAS_PROJECT_ID,
        observe: { endpointUrl: "https://observe.invalid" },
      },
      n4Build: true,
    });
    expect(config.plugins).toContainEqual(["expo-widgets", { enablePushNotifications: false }]);
    // Registered first so its entitlement mod runs after every other plugin's.
    expect(config.plugins?.[0]).toBe("./plugins/n4WithoutIosPushEntitlements.cjs");
    expect(config.android).toMatchObject({
      permissions: ["android.permission.REQUEST_INSTALL_PACKAGES"],
    });
  });

  it("stamps CI's N4 version and build number", () => {
    const config = withN4MobileConfig(
      { ...upstream, version: "2.5.0" },
      { N4_BUILD: "1", N4_VERSION: "0.1.16-nightly.20261210.4000007", N4_BUILD_NUMBER: "1019445" },
    );
    expect(config.version).toBe("0.1.16");
    expect(config.ios).toMatchObject({ buildNumber: "1019445" });
    expect(config.android).toMatchObject({ versionCode: 1019445 });
    expect(config.extra).toMatchObject({ n4Version: "0.1.16-nightly.20261210.4000007" });
    expect(withN4MobileConfig({ ...upstream, version: "2.5.0" }, { N4_BUILD: "1" }).version).toBe(
      "2.5.0",
    );
  });
});
