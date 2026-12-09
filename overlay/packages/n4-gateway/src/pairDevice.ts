import type { KeyPair, RandomBytes } from "@t3tools/n4-noise";

import { HandshakeFailedError, pairClient } from "./handshake.ts";
import type { CarrierSocket } from "./mux.ts";
import {
  bytesToHex,
  decodeJson,
  decodePairingCode,
  encodeJson,
  PAIRING_PATH_PREFIX,
  pairingLookupId,
  pairingPsk,
  parsePairingResponse,
  type PairingResponse,
} from "./pairing.ts";

export interface PairDeviceOptions {
  /** The gateway's WebSocket origin, such as `ws://192.168.1.20:3774`. */
  readonly gatewayUrl: string;
  readonly code: string;
  readonly name: string;
  readonly staticKeyPair: KeyPair;
  readonly createSocket: (url: string) => CarrierSocket;
  readonly random?: RandomBytes | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Spends a pairing code and returns what the device needs to connect from now on. */
export async function pairDevice(options: PairDeviceOptions): Promise<PairingResponse> {
  const secret = decodePairingCode(options.code);
  if (!secret) throw new HandshakeFailedError("not an N4 pairing code");
  const url = new URL(PAIRING_PATH_PREFIX + pairingLookupId(secret), options.gatewayUrl);
  const reply = await pairClient({
    socket: options.createSocket(url.toString()),
    psk: pairingPsk(secret),
    request: encodeJson({
      name: options.name,
      publicKey: bytesToHex(options.staticKeyPair.publicKey),
    }),
    random: options.random,
    timeoutMs: options.timeoutMs,
  });
  const response = parsePairingResponse(decodeJson(reply));
  if (!response) throw new HandshakeFailedError("the server sent an invalid pairing reply");
  return response;
}
