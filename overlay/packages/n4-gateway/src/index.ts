export {
  acceptClient,
  acceptPairing,
  ConnectFailedError,
  connectClient,
  HandshakeFailedError,
  pairClient,
  type AcceptClientOptions,
  type AcceptPairingOptions,
  type AuthorizedPeer,
  type ConnectClientOptions,
  type PairClientOptions,
  type PairingContext,
  type RandomBytes,
} from "./handshake.ts";
export { MuxSession, MuxStream, type CarrierSocket } from "./mux.ts";
export { FrameType, MAX_MESSAGE_LEN } from "./protocol.ts";
export * from "./pairing.ts";
export { pairDevice, PairingRefusedError, type PairDeviceOptions } from "./pairDevice.ts";
export * from "./discovery.ts";
export {
  bridgeSocket,
  createProxySessions,
  type ProxiedSocket,
  type ProxySessionOptions,
  type ProxySessions,
} from "./proxyCore.ts";
export {
  gatewayUrlFromAddress,
  listenForRemote,
  loopbackOrigin,
  movedRemote,
  pairRemoteFailure,
  pairRemoteWith,
  pendingProxyMoves,
  RemoteAddressError,
  remoteAnswersAt,
  remoteSessionOptions,
  settleProxyMoves,
  type LocateGateway,
  type PairedRemote,
  type PairRemoteFailure,
  type PairRemoteWithOptions,
  type ProxyListenOptions,
  type ProxyMove,
  type RemoteSessionOptions,
  type SavedRemote,
} from "./remote.ts";
