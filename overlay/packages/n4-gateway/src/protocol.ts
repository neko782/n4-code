// @effect-diagnostics extendsNativeError:off - Plain runtime shared with the React Native proxy, outside any Effect runtime.
import { MAX_PLAINTEXT_LEN } from "@t3tools/n4-noise";

export const PROLOGUE = new TextEncoder().encode("n4code-gateway/1");

export const FrameType = {
  Open: 1,
  Data: 2,
  Credit: 3,
  End: 4,
  Reset: 5,
  Ping: 6,
  Pong: 7,
} as const;
export type FrameType = (typeof FrameType)[keyof typeof FrameType];

const HEADER_LEN = 5;
export const MAX_DATA_LEN = MAX_PLAINTEXT_LEN - HEADER_LEN;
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

export function encodeFrame(type: FrameType, streamId: number, body?: Uint8Array): Uint8Array {
  const frame = new Uint8Array(HEADER_LEN + (body?.length ?? 0));
  const view = new DataView(frame.buffer);
  view.setUint8(0, type);
  view.setUint32(1, streamId);
  if (body) frame.set(body, HEADER_LEN);
  return frame;
}

export function decodeFrame(bytes: Uint8Array): Frame {
  if (bytes.length < HEADER_LEN) throw new ProtocolError("frame too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.getUint8(0);
  if (type < FrameType.Open || type > FrameType.Pong) throw new ProtocolError("unknown frame");
  return { type: type as FrameType, streamId: view.getUint32(1), body: bytes.subarray(HEADER_LEN) };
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
