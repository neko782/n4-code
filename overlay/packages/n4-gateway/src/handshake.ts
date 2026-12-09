// @effect-diagnostics globalTimers:off extendsNativeError:off - Plain runtime shared with the React Native proxy, outside any Effect runtime.
import {
  HandshakeState,
  N4_SESSION_PATTERN,
  NoiseTransport,
  type KeyPair,
  type RandomBytes,
} from "@t3tools/n4-noise";

import { carrierBytes, MuxSession, type CarrierSocket, type MuxStream } from "./mux.ts";
import { PROLOGUE } from "./protocol.ts";

const HANDSHAKE_TIMEOUT_MS = 15_000;

interface Terminable {
  terminate?: () => void;
}

// A rejected or failed handshake gets no WebSocket close frame, just a dropped connection.
function drop(socket: CarrierSocket): void {
  const terminate = (socket as CarrierSocket & Terminable).terminate;
  if (typeof terminate === "function") terminate.call(socket);
  else socket.close();
}

export class HandshakeFailedError extends Error {
  override readonly name = "HandshakeFailedError";
}

export interface ConnectClientOptions {
  /** A freshly created WebSocket to the gateway; it may still be connecting. */
  readonly socket: CarrierSocket;
  readonly serverStaticKey: Uint8Array;
  readonly staticKeyPair: KeyPair;
  readonly psk: Uint8Array;
  readonly random?: RandomBytes | undefined;
  readonly timeoutMs?: number | undefined;
  readonly onClose?: ((reason: string) => void) | undefined;
}

export function connectClient(options: ConnectClientOptions): Promise<MuxSession> {
  const { socket } = options;
  socket.binaryType = "arraybuffer";
  const handshake = new HandshakeState({
    pattern: N4_SESSION_PATTERN,
    initiator: true,
    prologue: PROLOGUE,
    staticKeyPair: options.staticKeyPair,
    remoteStaticKey: options.serverStaticKey,
    psk: options.psk,
    random: options.random,
  });
  return new Promise((resolve, reject) => {
    let session: MuxSession | undefined;
    const fail = (reason: string) => {
      if (session) return;
      clearTimeout(timer);
      drop(socket);
      reject(new HandshakeFailedError(reason));
    };
    const timer = setTimeout(
      () => fail("handshake timed out"),
      options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    );
    socket.addEventListener("open", () => {
      try {
        socket.send(handshake.writeMessage());
      } catch (error) {
        fail(error instanceof Error ? error.message : "handshake failed");
      }
    });
    socket.addEventListener("message", (event) => {
      if (session) {
        session.receive(carrierBytes(event.data));
        return;
      }
      try {
        handshake.readMessage(carrierBytes(event.data));
        clearTimeout(timer);
        session = new MuxSession({
          role: "client",
          socket,
          transport: new NoiseTransport(handshake.split()),
          onClose: options.onClose,
        });
        resolve(session);
      } catch (error) {
        fail(error instanceof Error ? error.message : "handshake failed");
      }
    });
    socket.addEventListener("close", () => {
      if (session) session.close("carrier closed");
      else fail("connection closed during handshake");
    });
    socket.addEventListener("error", () => fail("connection error"));
  });
}

export interface AuthorizedPeer {
  readonly psk: Uint8Array;
  readonly onConfirmed?: (() => void) | undefined;
  readonly onClose?: ((reason: string) => void) | undefined;
}

export interface AcceptClientOptions {
  /** An open server-side WebSocket. */
  readonly socket: CarrierSocket;
  readonly staticKeyPair: KeyPair;
  /** Returns the device's PSK, or undefined to drop the connection without a reply. */
  readonly authorize: (
    remoteStaticKey: Uint8Array,
  ) => AuthorizedPeer | undefined | Promise<AuthorizedPeer | undefined>;
  readonly onStream: (stream: MuxStream) => void;
  readonly random?: RandomBytes | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Resolves with the session, or undefined when the client was dropped. */
export function acceptClient(options: AcceptClientOptions): Promise<MuxSession | undefined> {
  const { socket } = options;
  socket.binaryType = "arraybuffer";
  const handshake = new HandshakeState({
    pattern: N4_SESSION_PATTERN,
    initiator: false,
    prologue: PROLOGUE,
    staticKeyPair: options.staticKeyPair,
    random: options.random,
  });
  return new Promise((resolve) => {
    let state: "awaiting" | "authorizing" | "done" = "awaiting";
    let session: MuxSession | undefined;
    const dropClient = () => {
      if (state === "done") return;
      state = "done";
      clearTimeout(timer);
      drop(socket);
      resolve(undefined);
    };
    const timer = setTimeout(dropClient, options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS);

    const authorize = async (message: Uint8Array) => {
      state = "authorizing";
      handshake.readMessage(message);
      const remoteStaticKey = handshake.remoteStaticKey;
      const peer = remoteStaticKey ? await options.authorize(remoteStaticKey) : undefined;
      if (!peer || state !== "authorizing") return dropClient();
      handshake.setPsk(peer.psk);
      const reply = handshake.writeMessage();
      session = new MuxSession({
        role: "gateway",
        socket,
        transport: new NoiseTransport(handshake.split()),
        onStream: options.onStream,
        onConfirmed: peer.onConfirmed,
        onClose: peer.onClose,
      });
      state = "done";
      clearTimeout(timer);
      socket.send(reply);
      resolve(session);
    };

    socket.addEventListener("message", (event) => {
      if (session) {
        session.receive(carrierBytes(event.data));
        return;
      }
      // Anything but exactly one handshake message before our reply is a protocol violation.
      if (state !== "awaiting") return dropClient();
      let message: Uint8Array;
      try {
        message = carrierBytes(event.data);
      } catch {
        return dropClient();
      }
      authorize(message).catch(dropClient);
    });
    socket.addEventListener("close", () => {
      if (session) session.close("carrier closed");
      else dropClient();
    });
    socket.addEventListener("error", () => {
      if (session) session.close("carrier error");
      else dropClient();
    });
  });
}
