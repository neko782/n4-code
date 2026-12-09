// @effect-diagnostics globalTimers:off extendsNativeError:off - Plain runtime shared with the React Native proxy, outside any Effect runtime.
import {
  HandshakeState,
  N4_PAIRING_PATTERN,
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

const errorReason = (error: unknown) => (error instanceof Error ? error.message : "pairing failed");

export interface PairClientOptions {
  /** A freshly created WebSocket to the gateway's pairing path; it may still be connecting. */
  readonly socket: CarrierSocket;
  readonly psk: Uint8Array;
  readonly request: Uint8Array;
  readonly random?: RandomBytes | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Runs the pairing handshake, sends one request and resolves with the server's one reply. */
export function pairClient(options: PairClientOptions): Promise<Uint8Array> {
  const { socket } = options;
  socket.binaryType = "arraybuffer";
  const handshake = new HandshakeState({
    pattern: N4_PAIRING_PATTERN,
    initiator: true,
    prologue: PROLOGUE,
    psk: options.psk,
    random: options.random,
  });
  return new Promise((resolve, reject) => {
    let transport: NoiseTransport | undefined;
    let settled = false;
    const finish = (error: string | undefined, reply?: Uint8Array) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      transport?.close();
      if (error === undefined && reply) {
        socket.close();
        resolve(reply);
      } else {
        drop(socket);
        reject(new HandshakeFailedError(error ?? "pairing failed"));
      }
    };
    const timer = setTimeout(
      () => finish("pairing timed out"),
      options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    );
    socket.addEventListener("open", () => {
      try {
        socket.send(handshake.writeMessage());
      } catch (error) {
        finish(errorReason(error));
      }
    });
    socket.addEventListener("message", (event) => {
      try {
        const message = carrierBytes(event.data);
        if (!transport) {
          handshake.readMessage(message);
          transport = new NoiseTransport(handshake.split());
          socket.send(transport.encrypt(options.request));
          return;
        }
        finish(undefined, transport.decrypt(message));
      } catch (error) {
        finish(errorReason(error));
      }
    });
    socket.addEventListener("close", () => finish("the server closed the pairing connection"));
    socket.addEventListener("error", () => finish("connection error"));
  });
}

export interface AcceptPairingOptions {
  /** An open server-side WebSocket on the pairing path. */
  readonly socket: CarrierSocket;
  readonly psk: Uint8Array;
  /** Called once the device proved it holds the code; undefined drops it without a reply. */
  readonly handle: (request: Uint8Array) => Promise<Uint8Array | undefined>;
  readonly random?: RandomBytes | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Resolves true when the device was answered, false when it was dropped. */
export function acceptPairing(options: AcceptPairingOptions): Promise<boolean> {
  const { socket } = options;
  socket.binaryType = "arraybuffer";
  const handshake = new HandshakeState({
    pattern: N4_PAIRING_PATTERN,
    initiator: false,
    prologue: PROLOGUE,
    psk: options.psk,
    random: options.random,
  });
  return new Promise((resolve) => {
    let state: "handshake" | "request" | "handling" | "done" = "handshake";
    let transport: NoiseTransport | undefined;
    const finish = (answered: boolean) => {
      if (state === "done") return;
      state = "done";
      clearTimeout(timer);
      transport?.close();
      if (!answered) drop(socket);
      resolve(answered);
    };
    const timer = setTimeout(() => finish(false), options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS);

    const handle = async (request: Uint8Array) => {
      const reply = await options.handle(request);
      if (!reply || state !== "handling" || !transport) return finish(false);
      socket.send(transport.encrypt(reply));
      finish(true);
    };

    socket.addEventListener("message", (event) => {
      try {
        const message = carrierBytes(event.data);
        if (state === "handshake") {
          handshake.readMessage(message);
          const reply = handshake.writeMessage();
          transport = new NoiseTransport(handshake.split());
          state = "request";
          socket.send(reply);
          return;
        }
        if (state !== "request" || !transport) return finish(false);
        state = "handling";
        handle(transport.decrypt(message)).catch(() => finish(false));
      } catch {
        finish(false);
      }
    });
    socket.addEventListener("close", () => finish(false));
    socket.addEventListener("error", () => finish(false));
  });
}
