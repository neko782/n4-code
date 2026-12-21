import { ByteReader } from "./byteReader.ts";
import type { ByteDuplex } from "./memorySocket.ts";

const MAX_LINE = 64 * 1024;
const MAX_HEADERS = 256;
// Framing and hop-by-hop headers are ours; the rest pass through.
const DROPPED_REQUEST_HEADERS = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-forwarded-proto",
]);
const NULL_BODY = new Set([101, 204, 205, 304]);

export interface ResponseHead {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
}

/**
 * Writes a request head as HTTP/1.1. `Headers` and `URL` already refuse line breaks. The server
 * sees the address the page uses, so the URLs it builds and the DPoP proofs it checks match.
 */
export function encodeRequestHead(
  method: string,
  url: URL,
  headers: Iterable<readonly [string, string]>,
): Uint8Array {
  let head = `${method} ${url.pathname}${url.search} HTTP/1.1\r\nhost: ${url.host}\r\n`;
  if (url.protocol === "https:" || url.protocol === "wss:") head += "x-forwarded-proto: https\r\n";
  for (const [name, value] of headers) head += `${name}: ${value}\r\n`;
  // Header values are byte strings, one character per byte.
  return Uint8Array.from(`${head}\r\n`, (character) => character.charCodeAt(0));
}

export async function readResponseHead(reader: ByteReader): Promise<ResponseHead> {
  for (;;) {
    const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(await reader.line(MAX_LINE));
    if (!match) throw new TypeError("the server sent a malformed response");
    const headers = new Headers();
    for (let count = 0; ; count++) {
      const line = await reader.line(MAX_LINE);
      if (line === "") break;
      const colon = line.indexOf(":");
      if (colon <= 0 || count >= MAX_HEADERS) {
        throw new TypeError("the server sent malformed headers");
      }
      headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    const status = Number(match[1]);
    // Informational responses, except a protocol switch, come before the real one.
    if (status >= 200 || status === 101) return { status, statusText: match[2] ?? "", headers };
  }
}

/** The response's body bytes, by its own framing. */
async function* bodyChunks(reader: ByteReader, headers: Headers): AsyncGenerator<Uint8Array> {
  if (/\bchunked\s*$/i.test(headers.get("transfer-encoding") ?? "")) {
    for (;;) {
      const size = /^([0-9a-f]{1,8})\s*(?:;.*)?$/i.exec(await reader.line(MAX_LINE));
      if (!size) throw new TypeError("the server sent a malformed chunk");
      let left = Number.parseInt(size[1]!, 16);
      if (left === 0) return;
      while (left > 0) {
        const part = await reader.some(left);
        if (part === undefined) throw new TypeError("the server closed the connection early");
        left -= part.length;
        yield part;
      }
      if ((await reader.line(2)) !== "") throw new TypeError("the server sent a malformed chunk");
    }
  }
  const declared = headers.get("content-length");
  if (declared !== null && !/^\d+$/.test(declared)) {
    throw new TypeError("the server sent a malformed length");
  }
  let left = declared === null ? Number.POSITIVE_INFINITY : Number(declared);
  while (left > 0) {
    const part = await reader.some(left);
    if (part === undefined) {
      if (declared === null) return;
      throw new TypeError("the server closed the connection early");
    }
    left -= part.length;
    yield part;
  }
}

async function send(duplex: ByteDuplex, head: Uint8Array, body: Blob | undefined): Promise<void> {
  const writer = duplex.writable.getWriter();
  await writer.write(head);
  if (body === undefined) return;
  const reader = body.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    await writer.write(value);
  }
}

/** `fetch` over one tunnelled connection: HTTP/1.1, one request per connection. */
export async function fetchOverDuplex(open: () => ByteDuplex, request: Request): Promise<Response> {
  request.signal.throwIfAborted();
  const url = new URL(request.url);
  const body =
    request.method === "GET" || request.method === "HEAD" ? undefined : await request.blob();
  request.signal.throwIfAborted();
  const headers = [...request.headers].filter(([name]) => !DROPPED_REQUEST_HEADERS.has(name));
  headers.push(["connection", "close"]);
  // A range is of the encoded bytes, so ranges stay unencoded.
  if (!request.headers.has("range")) headers.push(["accept-encoding", "gzip"]);
  if (body !== undefined) headers.push(["content-length", String(body.size)]);

  const duplex = open();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    request.signal.removeEventListener("abort", finish);
    duplex.destroy();
  };
  request.signal.addEventListener("abort", finish, { once: true });
  const failure = (cause: unknown) => {
    finish();
    return request.signal.aborted ? request.signal.reason : cause;
  };

  try {
    const reader = new ByteReader(duplex.readable);
    // A server may answer, or refuse, before it has read the whole body.
    send(duplex, encodeRequestHead(request.method, url, headers), body).catch(() => undefined);
    const head = await readResponseHead(reader);
    if (head.status === 101) throw new TypeError("the server switched protocols unasked");
    const init = { status: head.status, statusText: head.statusText, headers: head.headers };
    if (request.method === "HEAD" || NULL_BODY.has(head.status)) {
      finish();
      return new Response(null, init);
    }
    const chunks = bodyChunks(reader, new Headers(head.headers));
    let stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: async (controller) => {
        try {
          const { done, value } = await chunks.next();
          if (!done) return controller.enqueue(value as Uint8Array<ArrayBuffer>);
          finish();
          controller.close();
        } catch (cause) {
          controller.error(failure(cause));
        }
      },
      cancel: finish,
    });
    head.headers.delete("transfer-encoding");
    if (head.headers.get("content-encoding")?.toLowerCase() === "gzip") {
      stream = stream.pipeThrough(new DecompressionStream("gzip"));
      head.headers.delete("content-encoding");
      head.headers.delete("content-length");
    }
    return new Response(stream, init);
  } catch (cause) {
    throw failure(cause);
  }
}
