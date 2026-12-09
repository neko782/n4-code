// @effect-diagnostics globalDate:off globalTimers:off - Plain runtime shared with the React Native proxy, outside any Effect runtime.
import type { NoiseTransport } from "@t3tools/n4-noise";

import {
  decodeFrame,
  decodeUint32,
  encodeFrame,
  encodeUint32,
  FrameType,
  MAX_DATA_LEN,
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

const OPEN = 1;
const PING_INTERVAL_MS = 20_000;
const CLIENT_IDLE_TIMEOUT_MS = 50_000;
const GATEWAY_IDLE_TIMEOUT_MS = 70_000;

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
        if (this.#sendCredit > 2 ** 32) throw new ProtocolError("credit overflow");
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
  readonly socket: CarrierSocket;
  readonly transport: NoiseTransport;
  /** Gateway side: a client opened a stream. */
  readonly onStream?: ((stream: MuxStream) => void) | undefined;
  /** Gateway side: the first transport frame decrypted, which confirms the client holds its keys. */
  readonly onConfirmed?: (() => void) | undefined;
  readonly onClose?: ((reason: string) => void) | undefined;
}

/**
 * Multiplexed byte streams inside one Noise transport. Only the client opens streams; every
 * protocol or decryption error tears the whole session down.
 */
export class MuxSession {
  readonly remoteStaticKey: Uint8Array | null;
  readonly #options: MuxSessionOptions;
  readonly #streams = new Map<number, MuxStream>();
  #nextStreamId = 1;
  #lastRemoteStreamId = 0;
  #confirmed = false;
  #closed = false;
  #lastReceivedAt = Date.now();
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(options: MuxSessionOptions) {
    this.#options = options;
    this.remoteStaticKey = options.transport.remoteStaticKey;
    const idleTimeout =
      options.role === "client" ? CLIENT_IDLE_TIMEOUT_MS : GATEWAY_IDLE_TIMEOUT_MS;
    this.#timer = setInterval(() => {
      if (Date.now() - this.#lastReceivedAt > idleTimeout) this.close("idle timeout");
      else if (options.role === "client") this.send(FrameType.Ping, 0);
    }, PING_INTERVAL_MS);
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

  /** Feed one carrier message. */
  receive(ciphertext: Uint8Array): void {
    if (this.#closed) return;
    try {
      const frame = decodeFrame(this.#options.transport.decrypt(ciphertext));
      this.#lastReceivedAt = Date.now();
      if (!this.#confirmed) {
        this.#confirmed = true;
        this.#options.onConfirmed?.();
      }
      this.#dispatch(frame);
    } catch (error) {
      this.close(error instanceof Error ? error.message : "receive failed");
    }
  }

  send(type: FrameType, streamId: number, body?: Uint8Array): void {
    if (this.#closed) return;
    if (this.#options.socket.readyState !== OPEN) {
      this.close("carrier closed");
      return;
    }
    this.#options.socket.send(this.#options.transport.encrypt(encodeFrame(type, streamId, body)));
  }

  forget(streamId: number): void {
    this.#streams.delete(streamId);
  }

  close(reason = "closed"): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    this.#options.transport.close();
    for (const stream of this.#streams.values()) stream.close(reason);
    this.#options.socket.close(1000);
    this.#options.onClose?.(reason);
  }

  #dispatch(frame: Frame): void {
    switch (frame.type) {
      case FrameType.Ping:
        this.send(FrameType.Pong, 0, frame.body);
        return;
      case FrameType.Pong:
        return;
      case FrameType.Open:
        this.#acceptStream(frame.streamId);
        return;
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
