import type { N4DesktopBridge, N4PairingCodeMessage } from "@t3tools/n4-gateway/desktop";
import { ipcRenderer } from "electron";

import {
  N4_FORGET_SERVER_CHANNEL,
  N4_IDENTITY_FINGERPRINT_CHANNEL,
  N4_PAIR_SERVER_CHANNEL,
  N4_PAIRING_CODE_CHANNEL,
  N4_PROXY_MOVES_CHANNEL,
  N4_SETTLE_PROXY_MOVES_CHANNEL,
} from "./channels.ts";

let nextPairing = 0;

// Exposed in every build: the sandboxed preload cannot load the build flag, so main registers
// these handlers only in N4 builds.
export const n4DesktopBridge: N4DesktopBridge = {
  pairServer: (input, onConfirmationCode) => {
    const requestId = String(++nextPairing);
    const listener = (_event: unknown, message: N4PairingCodeMessage) => {
      if (message.requestId === requestId) onConfirmationCode?.(message.code);
    };
    ipcRenderer.on(N4_PAIRING_CODE_CHANNEL, listener);
    return ipcRenderer
      .invoke(N4_PAIR_SERVER_CHANNEL, { ...input, requestId })
      .finally(() => ipcRenderer.removeListener(N4_PAIRING_CODE_CHANNEL, listener));
  },
  identityFingerprint: (httpBaseUrl) =>
    ipcRenderer.invoke(N4_IDENTITY_FINGERPRINT_CHANNEL, { httpBaseUrl }),
  forgetServer: (httpBaseUrl) => ipcRenderer.invoke(N4_FORGET_SERVER_CHANNEL, { httpBaseUrl }),
  proxyMoves: () => ipcRenderer.invoke(N4_PROXY_MOVES_CHANNEL, {}),
  settleProxyMoves: (moves) => ipcRenderer.invoke(N4_SETTLE_PROXY_MOVES_CHANNEL, { moves }),
};
