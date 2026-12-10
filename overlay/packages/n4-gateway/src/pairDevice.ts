// @effect-diagnostics extendsNativeError:off - Plain runtime shared with React Native, outside any Effect runtime.
import type { TlsBackend } from "@t3tools/n4-tls";

import { HandshakeFailedError, pairClient } from "./handshake.ts";
import type { CarrierSocket } from "./mux.ts";
import {
  decodeJson,
  decodePairingCode,
  encodeJson,
  PAIRING_PATH_PREFIX,
  pairingIdentity,
  pairingLookupId,
  pairingPsk,
  parsePairingRefusal,
  parsePairingResponse,
  type PairingRefusal,
  type PairingResponse,
} from "./pairing.ts";

/** The server's owner denied the device, or didn't answer in time. Nothing was stored. */
export class PairingRefusedError extends Error {
  override readonly name = "PairingRefusedError";
  readonly reason: PairingRefusal;
  constructor(reason: PairingRefusal) {
    super(reason === "declined" ? "Pairing was declined." : "Pairing timed out.");
    this.reason = reason;
  }
}

export interface PairDeviceOptions {
  /** The gateway's WebSocket origin, such as `ws://192.168.1.20:4774`. */
  readonly gatewayUrl: string;
  readonly code: string;
  readonly name: string;
  readonly backend: TlsBackend;
  readonly createSocket: (url: string) => CarrierSocket;
  readonly timeoutMs?: number | undefined;
  /** Called with the connection's confirmation code while the server's owner decides. */
  readonly onConfirmationCode?: ((code: string) => void) | undefined;
}

/** Spends a pairing code and returns what the device needs to connect from now on. */
export async function pairDevice(options: PairDeviceOptions): Promise<PairingResponse> {
  const secret = decodePairingCode(options.code);
  if (!secret) throw new HandshakeFailedError("not an N4 pairing code");
  const url = new URL(PAIRING_PATH_PREFIX + pairingLookupId(secret), options.gatewayUrl);
  const reply = await pairClient({
    socket: options.createSocket(url.toString()),
    backend: options.backend,
    identity: pairingIdentity(secret),
    psk: pairingPsk(secret),
    request: encodeJson({ name: options.name }),
    timeoutMs: options.timeoutMs,
    onConfirmationCode: options.onConfirmationCode,
  });
  const refusal = parsePairingRefusal(decodeJson(reply));
  if (refusal) throw new PairingRefusedError(refusal);
  const response = parsePairingResponse(decodeJson(reply));
  if (!response) throw new HandshakeFailedError("the server sent an invalid pairing reply");
  return response;
}
