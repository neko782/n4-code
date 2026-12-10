import type { N4DesktopBridge } from "@t3tools/n4-gateway/desktop";
import { ipcRenderer } from "electron";

import {
  N4_FORGET_SERVER_CHANNEL,
  N4_IDENTITY_FINGERPRINT_CHANNEL,
  N4_PAIR_SERVER_CHANNEL,
} from "./channels.ts";

// Exposed in every build: the sandboxed preload cannot load the build flag, so main registers
// these handlers only in N4 builds.
export const n4DesktopBridge: N4DesktopBridge = {
  pairServer: (input) => ipcRenderer.invoke(N4_PAIR_SERVER_CHANNEL, input),
  identityFingerprint: (httpBaseUrl) =>
    ipcRenderer.invoke(N4_IDENTITY_FINGERPRINT_CHANNEL, { httpBaseUrl }),
  forgetServer: (httpBaseUrl) => ipcRenderer.invoke(N4_FORGET_SERVER_CHANNEL, { httpBaseUrl }),
};
