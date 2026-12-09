export {
  acceptClient,
  connectClient,
  HandshakeFailedError,
  type AcceptClientOptions,
  type AuthorizedPeer,
  type ConnectClientOptions,
} from "./handshake.ts";
export { MuxSession, MuxStream, type CarrierSocket } from "./mux.ts";
export { PROLOGUE } from "./protocol.ts";
