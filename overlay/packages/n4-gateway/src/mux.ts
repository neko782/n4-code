// @effect-diagnostics globalDate:off globalTimers:off - Plain runtime shared with the React Native proxy, outside any Effect runtime.
import type { TlsConnection } from "@t3tools/n4-tls";

import {
  decodeFrame,
  decodeUint32,
  encodeFrame,
  encodeUint32,
  FrameType,
  MAX_DATA_LEN,
  MessageReader,
  MAX_STREAMS,
  ProtocolError,
  STREAM_WINDOW,
  type Frame,
} from "./protocol.ts";

/** The subset of the WHATWG WebSocket that both `ws` (Node) and React Native provide. */
export interface CarrierSocket {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close" | "error" | "open", listener: () => void): void;
}

const PING_INTERVAL_MS = 20_000;
const CLIENT_IDLE_TIMEOUT_MS = 50_000;
// Long enough for a phone whose OS paused the app to come back to a working session.
const GATEWAY_IDLE_TIMEOUT_MS = 5 * 60_000;
// A keepalive tick this late means the OS paused this side, so silence says nothing about the peer.
const PAUSED_AFTER_MS = PING_INTERVAL_MS + 5_000;
const CHECK_TIMEOUT_MS = 2_000;

export function carrierBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data instanceof Uint8Array) return data;
  throw new ProtocolError("carrier sent a non-binary message");
}

export class MuxStream {
  readonly id: number;
  onData: ((bytes: Uint8Array) => void) | undefined;
  onEnd: (() => void) | undefined;
  onClose: ((error?: string) => void) | undefined;
  onDrain: (() => void) | undefined;
  readonly #session: MuxSession;
  #sendCredit = STREAM_WINDOW;
  #receiveRemaining = STREAM_WINDOW;
  #consumedSinceCredit = 0;
  #queue: Uint8Array[] = [];
  #endQueued = false;
  #localEnded = false;
  #remoteEnded = false;
  #closed = false;

  constructor(session: MuxSession, id: number) {
    this.#session = session;
    this.id = id;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /** Returns false when the peer's window is full; wait for `onDrain` before writing more. */
  write(bytes: Uint8Array): boolean {
    if (this.#closed || this.#endQueued) return false;
    if (bytes.length > 0) this.#queue.push(bytes);
    this.#flush();
    return this.#queue.length === 0;
  }

  end(): void {
    if (this.#closed || this.#endQueued) return;
    this.#endQueued = true;
    this.#flush();
  }

  reset(): void {
    if (this.#closed) return;
    this.#session.send(FrameType.Reset, this.id);
    this.close("reset locally");
  }

  /** Call once received bytes have been handed off, so the peer may send more. */
  consumed(length: number): void {
    if (this.#closed) return;
    this.#consumedSinceCredit += length;
    if (this.#consumedSinceCredit >= STREAM_WINDOW / 2) {
      this.#receiveRemaining += this.#consumedSinceCredit;
      this.#session.send(FrameType.Credit, this.id, encodeUint32(this.#consumedSinceCredit));
      this.#consumedSinceCredit = 0;
    }
  }

  receive(frame: Frame): void {
    switch (frame.type) {
      case FrameType.Data:
        if (this.#remoteEnded) throw new ProtocolError("data after end");
        if (frame.body.length > this.#receiveRemaining) throw new ProtocolError("window exceeded");
        this.#receiveRemaining -= frame.body.length;
        this.onData?.(frame.body);
        return;
      case FrameType.Credit:
        this.#sendCredit += decodeUint32(frame.body);
        // A peer only returns credit for bytes it received, so more than a window is a lie that
        // would let it make this side buffer without bound.
        if (this.#sendCredit > STREAM_WINDOW) throw new ProtocolError("credit overflow");
        this.#flush();
        return;
      case FrameType.End:
        if (this.#remoteEnded) throw new ProtocolError("duplicate end");
        this.#remoteEnded = true;
        this.onEnd?.();
        if (this.#localEnded) this.close();
        return;
      case FrameType.Reset:
        this.close("reset by peer");
        return;
      default:
        throw new ProtocolError("unexpected stream frame");
    }
  }

  close(error?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#queue = [];
    this.#session.forget(this.id);
    this.onClose?.(error);
  }

  #flush(): void {
    while (this.#queue.length > 0 && this.#sendCredit > 0) {
      const head = this.#queue[0];
      if (!head) break;
      const length = Math.min(head.length, MAX_DATA_LEN, this.#sendCredit);
      this.#session.send(FrameType.Data, this.id, head.subarray(0, length));
      this.#sendCredit -= length;
      if (length === head.length) this.#queue.shift();
      else this.#queue[0] = head.subarray(length);
    }
    if (this.#queue.length > 0) return;
    if (this.#endQueued && !this.#localEnded) {
      this.#localEnded = true;
      this.#session.send(FrameType.End, this.id);
      if (this.#remoteEnded) this.close();
      return;
    }
    this.onDrain?.();
  }
}

export interface MuxSessionOptions {
  readonly role: "client" | "gateway";
  /** The finished TLS connection; the session takes over its `onData` and `onClose`. */
  readonly connection: TlsConnection;
  /** Gateway side: the PSK identity the device presented. */
  readonly identity?: string | undefined;
  /** Gateway side: a client opened a stream. */
  readonly onStream?: ((stream: MuxStream) => void) | undefined;
  /** Client side: a notice from the gateway. */
  readonly onControl?: ((message: unknown) => void) | undefined;
  readonly onClose?: ((reason: string) => void) | undefined;
}

/**
 * Multiplexed byte streams inside one TLS connection. Only the client opens streams; every
 * protocol or TLS error tears the whole session down.
 */
export class MuxSession {
  readonly identity: string | undefined;
  readonly #options: MuxSessionOptions;
  readonly #streams = new Map<number, MuxStream>();
  readonly #reader = new MessageReader();
  #nextStreamId = 1;
  #lastRemoteStreamId = 0;
  #closed = false;
  #lastReceivedAt = Date.now();
  #lastTickAt = Date.now();
  #checks = 0;
  #checking: Promise<boolean> | undefined;
  #endCheck: ((alive: boolean) => void) | undefined;
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(options: MuxSessionOptions) {
    this.#options = options;
    this.identity = options.identity;
    options.connection.onData = (plaintext) => this.receive(plaintext);
    options.connection.onClose = (reason) => this.close(reason);
    this.#timer = setInterval(() => this.#tick(), PING_INTERVAL_MS);
  }

  #tick(): void {
    const now = Date.now();
    const paused = now - this.#lastTickAt > PAUSED_AFTER_MS;
    this.#lastTickAt = now;
    if (paused) {
      this.#lastReceivedAt = now;
      if (this.#options.role === "client") {
        void this.check();
        return;
      }
    }
    const idleTimeout =
      this.#options.role === "client" ? CLIENT_IDLE_TIMEOUT_MS : GATEWAY_IDLE_TIMEOUT_MS;
    if (now - this.#lastReceivedAt > idleTimeout) this.close("idle timeout");
    // Both sides ping: Android stops a backgrounded app's timers but still delivers messages, so
    // the gateway's pings keep a session going that the phone itself no longer can.
    else this.send(FrameType.Ping, 0);
  }

  /**
   * Asks the peer for a sign of life and closes the session if none comes in time. Only the
   * answer to this very question counts: frames may have queued up before the path died.
   */
  check(): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    if (this.#checking) return this.#checking;
    this.#checking = new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      this.#endCheck = (alive) => {
        clearTimeout(timer);
        this.#endCheck = undefined;
        this.#checking = undefined;
        resolve(alive);
      };
      const ask = () => {
        const askedAt = Date.now();
        this.#checks += 1;
        timer = setTimeout(() => {
          // Paused again while waiting: the answer may be about to arrive, so ask afresh.
          if (Date.now() - askedAt > CHECK_TIMEOUT_MS * 2) ask();
          else this.close("no answer after a pause");
        }, CHECK_TIMEOUT_MS);
        this.send(FrameType.Ping, 0, encodeUint32(this.#checks));
      };
      ask();
    });
    return this.#checking;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get streamCount(): number {
    return this.#streams.size;
  }

  openStream(): MuxStream {
    if (this.#options.role !== "client") throw new ProtocolError("only clients open streams");
    if (this.#closed) throw new ProtocolError("session closed");
    const stream = new MuxStream(this, this.#nextStreamId);
    this.#nextStreamId += 2;
    this.#streams.set(stream.id, stream);
    this.send(FrameType.Open, stream.id);
    return stream;
  }

  /** Feed TLS plaintext. */
  receive(plaintext: Uint8Array): void {
    if (this.#closed) return;
    try {
      this.#lastReceivedAt = Date.now();
      for (const message of this.#reader.push(plaintext)) {
        if (this.#closed) return;
        this.#dispatch(decodeFrame(message));
      }
    } catch (error) {
      this.close(error instanceof Error ? error.message : "receive failed");
    }
  }

  send(type: FrameType, streamId: number, body?: Uint8Array): void {
    if (this.#closed) return;
    try {
      this.#options.connection.write(encodeFrame(type, streamId, body));
    } catch {
      this.close("connection closed");
    }
  }

  /** Gateway side: sends a JSON notice to the client. */
  sendControl(message: unknown): void {
    if (this.#options.role !== "gateway") throw new ProtocolError("only the gateway sends notices");
    this.send(FrameType.Control, 0, new TextEncoder().encode(JSON.stringify(message)));
  }

  forget(streamId: number): void {
    this.#streams.delete(streamId);
  }

  close(reason = "closed"): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    this.#endCheck?.(false);
    for (const stream of this.#streams.values()) stream.close(reason);
    this.#options.connection.close();
    this.#options.onClose?.(reason);
  }

  #dispatch(frame: Frame): void {
    switch (frame.type) {
      case FrameType.Ping:
        this.send(FrameType.Pong, 0, frame.body);
        return;
      case FrameType.Pong:
        if (frame.body.length === 4 && decodeUint32(frame.body) === this.#checks) {
          this.#endCheck?.(true);
        }
        return;
      case FrameType.Open:
        this.#acceptStream(frame.streamId);
        return;
      case FrameType.Control: {
        if (this.#options.role !== "client") throw new ProtocolError("clients send no notices");
        let message: unknown;
        try {
          message = JSON.parse(new TextDecoder().decode(frame.body));
        } catch {
          throw new ProtocolError("bad notice");
        }
        this.#options.onControl?.(message);
        return;
      }
      default: {
        // Frames for a stream this side already closed may still be in flight.
        this.#streams.get(frame.streamId)?.receive(frame);
      }
    }
  }

  #acceptStream(streamId: number): void {
    if (this.#options.role !== "gateway") throw new ProtocolError("gateway cannot open streams");
    if (streamId % 2 !== 1 || streamId <= this.#lastRemoteStreamId) {
      throw new ProtocolError("bad stream id");
    }
    if (this.#streams.size >= MAX_STREAMS) {
      this.#lastRemoteStreamId = streamId;
      this.send(FrameType.Reset, streamId);
      return;
    }
    this.#lastRemoteStreamId = streamId;
    const stream = new MuxStream(this, streamId);
    this.#streams.set(streamId, stream);
    this.#options.onStream?.(stream);
  }
}
