// @effect-diagnostics extendsNativeError:off - Plain runtime shared with the React Native proxy, outside any Effect runtime.

/**
 * Inside the TLS stream everything is a message: `length (u32 BE) ‖ payload`. The pairing
 * exchange sends one JSON message each way; a session's messages are mux frames.
 */
export const FrameType = {
  Open: 1,
  Data: 2,
  Credit: 3,
  End: 4,
  Reset: 5,
  Ping: 6,
  Pong: 7,
  /** Gateway → client, stream 0: a JSON notice such as a new directory key. */
  Control: 8,
} as const;
export type FrameType = (typeof FrameType)[keyof typeof FrameType];

const LENGTH_LEN = 4;
const FRAME_HEADER_LEN = 5;
export const MAX_MESSAGE_LEN = 64 * 1024;
export const MAX_DATA_LEN = MAX_MESSAGE_LEN - FRAME_HEADER_LEN;
/** Largest WebSocket message a sender emits; receivers accept up to 4x this. */
export const CARRIER_CHUNK_LEN = 64 * 1024;
export const MAX_CARRIER_MESSAGE = 4 * CARRIER_CHUNK_LEN;
// Per stream and direction. Bounds what one peer can make the other buffer.
export const STREAM_WINDOW = 256 * 1024;
export const MAX_STREAMS = 128;

export interface Frame {
  readonly type: FrameType;
  readonly streamId: number;
  readonly body: Uint8Array;
}

export class ProtocolError extends Error {
  override readonly name = "ProtocolError";
}

export function encodeMessage(payload: Uint8Array): Uint8Array {
  if (payload.length > MAX_MESSAGE_LEN) throw new ProtocolError("message too long");
  const message = new Uint8Array(LENGTH_LEN + payload.length);
  new DataView(message.buffer).setUint32(0, payload.length);
  message.set(payload, LENGTH_LEN);
  return message;
}

/** Reassembles messages from TLS plaintext, which arrives in arbitrary pieces. */
export class MessageReader {
  #buffer = new Uint8Array(0);

  /** Returns every message completed by `chunk`. */
  push(chunk: Uint8Array): Uint8Array[] {
    const joined = new Uint8Array(this.#buffer.length + chunk.length);
    joined.set(this.#buffer);
    joined.set(chunk, this.#buffer.length);
    const messages: Uint8Array[] = [];
    let offset = 0;
    while (joined.length - offset >= LENGTH_LEN) {
      const length = new DataView(joined.buffer, offset).getUint32(0);
      if (length > MAX_MESSAGE_LEN) throw new ProtocolError("message too long");
      if (joined.length - offset - LENGTH_LEN < length) break;
      messages.push(joined.slice(offset + LENGTH_LEN, offset + LENGTH_LEN + length));
      offset += LENGTH_LEN + length;
    }
    this.#buffer = joined.slice(offset);
    return messages;
  }
}

export function encodeFrame(type: FrameType, streamId: number, body?: Uint8Array): Uint8Array {
  const length = FRAME_HEADER_LEN + (body?.length ?? 0);
  if (length > MAX_MESSAGE_LEN) throw new ProtocolError("frame too long");
  const message = new Uint8Array(LENGTH_LEN + length);
  const view = new DataView(message.buffer);
  view.setUint32(0, length);
  view.setUint8(LENGTH_LEN, type);
  view.setUint32(LENGTH_LEN + 1, streamId);
  if (body) message.set(body, LENGTH_LEN + FRAME_HEADER_LEN);
  return message;
}

export function decodeFrame(bytes: Uint8Array): Frame {
  if (bytes.length < FRAME_HEADER_LEN) throw new ProtocolError("frame too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.getUint8(0);
  if (type < FrameType.Open || type > FrameType.Control) throw new ProtocolError("unknown frame");
  return {
    type: type as FrameType,
    streamId: view.getUint32(1),
    body: bytes.subarray(FRAME_HEADER_LEN),
  };
}

export function encodeUint32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

export function decodeUint32(bytes: Uint8Array): number {
  if (bytes.length !== 4) throw new ProtocolError("bad credit frame");
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
}
