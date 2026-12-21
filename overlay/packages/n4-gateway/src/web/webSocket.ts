// @effect-diagnostics globalTimers:off - Browser runtime, outside any Effect runtime.
import { concatBytes } from "@noble/hashes/utils.js";

import { ByteReader } from "./byteReader.ts";
import { encodeRequestHead, readResponseHead } from "./http.ts";
import type { ByteDuplex } from "./memorySocket.ts";

const Opcode = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;
const ACCEPT_SUFFIX = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CLOSE_TIMEOUT_MS = 5_000;
// More than any message the server sends; it only bounds what a broken length can allocate.
const MAX_MESSAGE = 512 * 1024 * 1024;
const NORMAL = 1000;
const PROTOCOL_ERROR = 1002;
const NO_STATUS = 1005;
const ABNORMAL = 1006;

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

async function expectedAccept(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(key + ACCEPT_SUFFIX));
  return base64(new Uint8Array(digest));
}

function encodeFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const extended = payload.length < 126 ? 0 : payload.length < 65_536 ? 2 : 8;
  const frame = new Uint8Array(6 + extended + payload.length);
  const view = new DataView(frame.buffer);
  frame[0] = 0x80 | opcode;
  frame[1] = 0x80 | (extended === 0 ? payload.length : extended === 2 ? 126 : 127);
  if (extended === 2) view.setUint16(2, payload.length);
  if (extended === 8) view.setBigUint64(2, BigInt(payload.length));
  const mask = crypto.getRandomValues(frame.subarray(2 + extended, 6 + extended));
  const start = 6 + extended;
  for (let index = 0; index < payload.length; index++) {
    frame[start + index] = payload[index]! ^ mask[index & 3]!;
  }
  return frame;
}

interface Frame {
  readonly final: boolean;
  readonly opcode: number;
  readonly payload: Uint8Array;
}

async function readFrame(reader: ByteReader): Promise<Frame> {
  const [first, second] = (await reader.exactly(2)) as unknown as [number, number];
  // No extension was offered, and a server never masks.
  if ((first & 0x70) !== 0 || (second & 0x80) !== 0) throw new TypeError("bad WebSocket frame");
  let length = second & 0x7f;
  if (length >= 126) {
    const wide = length === 127;
    const bytes = await reader.exactly(wide ? 8 : 2);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    length = wide ? Number(view.getBigUint64(0)) : view.getUint16(0);
  }
  const opcode = first & 0x0f;
  const final = (first & 0x80) !== 0;
  if (length > MAX_MESSAGE || (opcode >= 8 && (length > 125 || !final))) {
    throw new TypeError("bad WebSocket frame");
  }
  return { final, opcode, payload: await reader.exactly(length) };
}

/**
 * A `WebSocket` (RFC 6455, no extensions) over a tunnelled connection, with the parts of the
 * browser's interface the app uses.
 */
export class TunnelWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readonly extensions = "";
  protocol = "";
  binaryType: BinaryType = "blob";
  readyState: number = TunnelWebSocket.CONNECTING;
  bufferedAmount = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  private readonly duplex: ByteDuplex;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  /** Keeps frames in order while a Blob is read. */
  private sending: Promise<void> = Promise.resolve();
  private closeSent = false;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(open: () => ByteDuplex, url: string | URL, protocols: string | string[] = []) {
    super();
    this.url = String(url);
    this.duplex = open();
    this.writer = this.duplex.writable.getWriter();
    this.writer.closed.catch(() => undefined);
    void this.run(new URL(this.url), [protocols].flat());
  }

  send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
    if (this.readyState === TunnelWebSocket.CONNECTING) {
      throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
    }
    if (this.readyState !== TunnelWebSocket.OPEN) return;
    if (typeof data === "string") {
      this.queue(Opcode.text, new TextEncoder().encode(data));
    } else if (data instanceof Blob) {
      this.queue(
        Opcode.binary,
        data.arrayBuffer().then((bytes) => new Uint8Array(bytes)),
        data.size,
      );
    } else {
      // Copied now: the caller may reuse its buffer.
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      this.queue(Opcode.binary, view.slice());
    }
  }

  close(code?: number, reason = ""): void {
    if (code !== undefined && code !== NORMAL && !(code >= 3000 && code <= 4999)) {
      throw new DOMException(`Invalid close code ${code}.`, "InvalidAccessError");
    }
    if (this.readyState >= TunnelWebSocket.CLOSING) return;
    const connecting = this.readyState === TunnelWebSocket.CONNECTING;
    this.readyState = TunnelWebSocket.CLOSING;
    if (connecting) {
      this.duplex.destroy();
      return;
    }
    this.sendClose(code, reason);
    this.closeTimer = setTimeout(() => this.duplex.destroy(), CLOSE_TIMEOUT_MS);
  }

  private sendClose(code: number | undefined, reason: string): void {
    if (this.closeSent) return;
    this.closeSent = true;
    const text = new TextEncoder().encode(reason);
    const payload = new Uint8Array(code === undefined ? 0 : 2 + text.length);
    if (code !== undefined) {
      new DataView(payload.buffer).setUint16(0, code);
      payload.set(text, 2);
    }
    this.queue(Opcode.close, payload);
  }

  private queue(
    opcode: number,
    payload: Uint8Array | Promise<Uint8Array>,
    size = payload instanceof Uint8Array ? payload.length : 0,
  ): void {
    this.bufferedAmount += size;
    this.sending = this.sending
      .then(async () => {
        await this.writer.write(encodeFrame(opcode, await payload));
        this.bufferedAmount -= size;
      })
      // A failed write means the connection is gone; the reader reports that.
      .catch(() => undefined);
  }

  private emit(event: Event): void {
    // As the platform does, a throwing handler must not stop the socket.
    const handler = this[`on${event.type}` as "onopen"];
    if (handler) this.addEventListener(event.type, handler as EventListener, { once: true });
    this.dispatchEvent(event);
  }

  private async run(url: URL, protocols: ReadonlyArray<string>): Promise<void> {
    let ending = { code: ABNORMAL, reason: "", clean: false };
    try {
      const reader = new ByteReader(this.duplex.readable);
      await this.handshake(reader, url, protocols);
      if (this.readyState === TunnelWebSocket.CONNECTING) {
        this.readyState = TunnelWebSocket.OPEN;
        this.emit(new Event("open"));
      }
      ending = await this.receive(reader);
    } catch (cause) {
      // Closing from this end while the peer is still answering is no error.
      if (this.readyState !== TunnelWebSocket.CLOSING || !this.closeSent) {
        console.warn("[n4] WebSocket failed", cause);
        this.emit(new Event("error"));
      }
    }
    clearTimeout(this.closeTimer);
    await this.sending;
    this.readyState = TunnelWebSocket.CLOSED;
    this.duplex.destroy();
    this.emit(
      new CloseEvent("close", {
        code: ending.code,
        reason: ending.reason,
        wasClean: ending.clean,
      }),
    );
  }

  private async handshake(
    reader: ByteReader,
    url: URL,
    protocols: ReadonlyArray<string>,
  ): Promise<void> {
    const key = base64(crypto.getRandomValues(new Uint8Array(16)));
    const headers = new Headers({
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": key,
    });
    if (protocols.length > 0) headers.set("sec-websocket-protocol", protocols.join(", "));
    await this.writer.write(encodeRequestHead("GET", url, headers));
    const head = await readResponseHead(reader);
    if (
      head.status !== 101 ||
      head.headers.get("sec-websocket-accept") !== (await expectedAccept(key))
    ) {
      throw new TypeError(`the server refused the WebSocket (${head.status})`);
    }
    this.protocol = head.headers.get("sec-websocket-protocol") ?? "";
  }

  private async receive(
    reader: ByteReader,
  ): Promise<{ readonly code: number; readonly reason: string; readonly clean: boolean }> {
    let kind: number | undefined;
    let parts: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { final, opcode, payload } = await readFrame(reader);
      if (opcode === Opcode.ping) {
        this.queue(Opcode.pong, payload.slice());
        continue;
      }
      if (opcode === Opcode.pong) continue;
      if (opcode === Opcode.close) {
        const code =
          payload.length < 2
            ? undefined
            : new DataView(payload.buffer, payload.byteOffset).getUint16(0);
        this.readyState = TunnelWebSocket.CLOSING;
        this.sendClose(code, "");
        return {
          code: code ?? NO_STATUS,
          reason: new TextDecoder().decode(payload.subarray(2)),
          clean: true,
        };
      }
      const starts = opcode === Opcode.text || opcode === Opcode.binary;
      length += payload.length;
      if (starts === (kind !== undefined) || (!starts && opcode !== 0) || length > MAX_MESSAGE) {
        this.sendClose(PROTOCOL_ERROR, "");
        throw new TypeError("bad WebSocket message");
      }
      if (starts) kind = opcode;
      parts.push(payload);
      if (!final) continue;
      const message = parts.length === 1 ? parts[0]! : concatBytes(...parts);
      const data =
        kind === Opcode.text
          ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(message)
          : this.binaryType === "blob"
            ? new Blob([message as Uint8Array<ArrayBuffer>])
            : message.slice().buffer;
      kind = undefined;
      parts = [];
      length = 0;
      if (this.readyState === TunnelWebSocket.OPEN) {
        this.emit(new MessageEvent("message", { data, origin: new URL(this.url).origin }));
      }
    }
  }
}
