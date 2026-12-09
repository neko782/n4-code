export {
  startClientProxy,
  type ClientProxyOptions,
  type RunningClientProxy,
} from "./clientProxy.ts";
export {
  startGateway,
  type GatewayOptions,
  type PendingPairing,
  type RunningGateway,
} from "./gateway.ts";
export {
  discoverOnLan,
  startDiscoveryResponder,
  type DiscoveredGateway,
  type DiscoveryResponderOptions,
} from "./discovery.ts";
export {
  gatewayUrlFromAddress,
  pairRemote,
  RemoteAddressError,
  startRemoteProxy,
  type PairRemoteOptions,
  type RemoteProxyOptions,
  type SavedRemote,
} from "./remote.ts";
