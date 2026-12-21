// The one place N4's names and IDs live. scripts/n4/rebrand.ts and the N4 runtime hooks both read
// it; a fork that distributes its own builds changes the IDs, meetUrl and webAppUrl here.
export const N4_BRAND = {
  displayName: "N4 Code",
  shortName: "N4",
  cliName: "n4",
  serviceName: "n4code",
  appId: "org.uwunya.n4code",
  iosBundleId: "org.uwunya.n4code",
  androidPackage: "org.uwunya.n4code",
  urlScheme: "n4code",
  homeDirName: ".n4",
  /** GitHub `owner/repo` whose Releases carry N4's builds and update feeds. */
  releaseRepository: "neko782/n4-code",
  /** The deployed infra/n4-meet Worker; empty turns directory lookups off. */
  meetUrl: "https://n4-meet.uwunya.org",
  /** The web app, served by the deployed infra/n4-web Worker. */
  webAppUrl: "https://n4.uwunya.org",
} as const;
