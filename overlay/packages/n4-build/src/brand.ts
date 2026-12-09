// The one place N4's names and placeholder IDs live. scripts/n4/rebrand.ts and the N4 runtime
// hooks both read it; change the IDs here before distributing builds of your own.
export const N4_BRAND = {
  displayName: "N4 Code",
  shortName: "N4",
  cliName: "n4",
  serviceName: "n4code",
  appId: "io.github.neko782.n4code",
  iosBundleId: "io.github.neko782.n4code",
  androidPackage: "io.github.neko782.n4code",
  urlScheme: "n4code",
  homeDirName: ".n4",
  /** Your deployed infra/n4-meet Worker; empty turns directory lookups off. */
  meetUrl: "",
} as const;
