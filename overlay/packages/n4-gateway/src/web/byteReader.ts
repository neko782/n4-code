const CR = 13;
const LF = 10;

/** Pulls exact amounts of bytes out of a stream of arbitrary chunks. */
export class ByteReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffered: Uint8Array = new Uint8Array();

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  /** The next bytes, at most `max` of them, or undefined at the end. */
  async some(max = Number.POSITIVE_INFINITY): Promise<Uint8Array | undefined> {
    while (this.buffered.length === 0) {
      const { done, value } = await this.reader.read();
      if (done) return undefined;
      this.buffered = value;
    }
    const taken = this.buffered.subarray(0, max);
    this.buffered = this.buffered.subarray(taken.length);
    return taken;
  }

  /** Exactly `length` bytes; throws when the stream ends first. */
  async exactly(length: number): Promise<Uint8Array> {
    const first = length === 0 ? new Uint8Array() : await this.some(length);
    if (first?.length === length) return first;
    const bytes = new Uint8Array(length);
    let filled = 0;
    for (let part = first; ; part = await this.some(length - filled)) {
      if (part === undefined) throw new TypeError("the server closed the connection early");
      bytes.set(part, filled);
      filled += part.length;
      if (filled === length) return bytes;
    }
  }

  /** One CRLF line without its ending, at most `limit` bytes long. */
  async line(limit: number): Promise<string> {
    let text = "";
    for (;;) {
      const part = await this.some();
      if (part === undefined) throw new TypeError("the server closed the connection early");
      const newline = part.indexOf(LF);
      const taken = newline < 0 ? part : part.subarray(0, newline + 1);
      if (newline >= 0) this.unread(part.subarray(newline + 1));
      // HTTP header bytes are Latin-1.
      for (const byte of taken) text += String.fromCharCode(byte);
      if (text.length > limit) throw new TypeError("the server sent an overlong line");
      if (newline < 0) continue;
      return text.slice(0, text.charCodeAt(text.length - 2) === CR ? -2 : -1);
    }
  }

  private unread(rest: Uint8Array): void {
    if (rest.length === 0) return;
    if (this.buffered.length === 0) {
      this.buffered = rest;
      return;
    }
    const joined = new Uint8Array(rest.length + this.buffered.length);
    joined.set(rest);
    joined.set(this.buffered, rest.length);
    this.buffered = joined;
  }
}
