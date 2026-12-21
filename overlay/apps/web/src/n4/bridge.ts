import type { N4DesktopBridge } from "@t3tools/n4-gateway/desktop";

let webBridge: N4DesktopBridge | undefined;

/** The hosted web app keeps its paired servers itself; see webApp.ts. */
export function setWebN4Bridge(bridge: N4DesktopBridge): void {
  webBridge = bridge;
}

/** Pairs with and forgets N4 servers: the desktop's main process, or this page in the web app. */
export const n4Bridge = (): N4DesktopBridge | undefined => window.desktopBridge?.n4 ?? webBridge;
