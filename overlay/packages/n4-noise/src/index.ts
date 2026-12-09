export { HandshakeState, type HandshakeOptions, type HandshakeResult } from "./handshake.ts";
export { PATTERNS, protocolName, type PatternName } from "./patterns.ts";
export {
  DHLEN,
  generateKeyPair,
  keyPairFromSecret,
  MAX_MESSAGE_LEN,
  NoiseError,
  PSKLEN,
  type KeyPair,
  type RandomBytes,
} from "./primitives.ts";
export {
  DEFAULT_REKEY_INTERVAL,
  MAX_PLAINTEXT_LEN,
  NoiseTransport,
  type TransportOptions,
} from "./transport.ts";

export const N4_SESSION_PATTERN = "IKhfs+psk2" as const;
export const N4_PAIRING_PATTERN = "NNhfs+psk0" as const;
