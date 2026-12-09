export {
  acceptClient,
  acceptPairing,
  connectClient,
  HandshakeFailedError,
  pairClient,
  type AcceptClientOptions,
  type AcceptPairingOptions,
  type AuthorizedPeer,
  type ConnectClientOptions,
  type PairClientOptions,
} from "./handshake.ts";
export { MuxSession, MuxStream, type CarrierSocket } from "./mux.ts";
export { PROLOGUE } from "./protocol.ts";
export * from "./pairing.ts";
export { pairDevice, type PairDeviceOptions } from "./pairDevice.ts";
export * from "./discovery.ts";
