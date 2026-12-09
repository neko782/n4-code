// @effect-diagnostics nodeBuiltinImport:off - Node adapter for raw TCP sockets.
import type * as NodeNet from "node:net";

import type { MuxStream } from "../mux.ts";

/** Pipes a TCP socket through a mux stream both ways, with the stream's window as backpressure. */
export function bridgeSocket(stream: MuxStream, socket: NodeNet.Socket): void {
  stream.onData = (bytes) => {
    socket.write(bytes, () => stream.consumed(bytes.length));
  };
  stream.onEnd = () => socket.end();
  stream.onDrain = () => socket.resume();
  stream.onClose = (error) => {
    if (error) socket.destroy();
  };
  socket.on("data", (chunk: Buffer) => {
    if (!stream.write(chunk)) socket.pause();
  });
  socket.on("end", () => stream.end());
  socket.on("close", () => {
    if (!stream.isClosed) stream.reset();
  });
  socket.on("error", () => stream.reset());
}
