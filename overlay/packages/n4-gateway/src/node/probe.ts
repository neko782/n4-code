// @effect-diagnostics nodeBuiltinImport:off - Dials the gateway's public address from this machine.
import * as NodeDns from "node:dns";

import { WebSocket } from "ws";

const PROBE_TIMEOUT_MS = 5_000;

/**
 * Whether a WebSocket to `url` opens, which only the gateway behind it can answer. It closes at
 * once, so the gateway drops it as one more connection without a ClientHello. `connectHost` is
 * dialled in place of the URL's host, which still names the TLS and HTTP host.
 */
export function probeGateway(
  url: string,
  options: { readonly connectHost?: string | undefined; readonly signal: AbortSignal },
): Promise<boolean> {
  const { connectHost, signal } = options;
  return new Promise((resolve) => {
    const socket = new WebSocket(url, {
      perMessageDeflate: false,
      handshakeTimeout: PROBE_TIMEOUT_MS,
      ...(connectHost === undefined
        ? {}
        : {
            lookup: (_host: string, lookupOptions: NodeDns.LookupOptions, callback: never) =>
              NodeDns.lookup(connectHost, lookupOptions, callback),
          }),
    });
    const settle = (opened: boolean) => {
      signal.removeEventListener("abort", abort);
      socket.terminate();
      resolve(opened);
    };
    const abort = () => settle(false);
    signal.addEventListener("abort", abort);
    socket.once("open", () => settle(true));
    // Stays attached: terminating a socket that is still connecting reports an error too.
    socket.on("error", () => settle(false));
  });
}

/**
 * Whether cloudflared, asked at its metrics address, holds a connection to Cloudflare's edge. Only
 * its own "none" counts as no: an endpoint that can't be read says nothing about the tunnel.
 */
export async function cloudflaredConnected(
  metricsAddress: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const response = await fetch(`http://${metricsAddress}/ready`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
    });
    await response.body?.cancel();
    return response.status !== 503;
  } catch {
    return true;
  }
}
