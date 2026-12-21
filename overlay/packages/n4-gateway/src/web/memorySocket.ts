// @effect-diagnostics globalTimers:off - Browser runtime, outside any Effect runtime.
import type { ProxiedSocket } from "../proxyCore.ts";

/** The app's end of a connection to the server, as byte streams. */
export interface ByteDuplex {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  /** Drops the connection both ways. */
  readonly destroy: () => void;
}

/**
 * Two ends of an in-memory connection, for a browser, which has no loopback sockets: `socket` goes
 * to `ProxySessions.attach` in place of an accepted TCP connection and the app keeps `duplex`.
 */
export function memorySocket(): { readonly socket: ProxiedSocket; readonly duplex: ByteDuplex } {
  const listeners = {
    data: [] as Array<(chunk: Uint8Array) => void>,
    end: [] as Array<() => void>,
    close: [] as Array<() => void>,
    error: [] as Array<() => void>,
  };
  const emit = (event: "end" | "close") => {
    for (const listener of listeners[event]) listener();
  };

  let destroyed = false;
  // Until `attach` resumes it, nothing listens: what the app writes waits.
  let paused = true;
  let resumed: (() => void) | undefined;
  let appEnded = false;
  let serverEnded = false;
  // Write callbacks whose bytes the app has not read yet: calling one grants the peer more window.
  let unread: Array<() => void> = [];
  let incoming!: ReadableStreamDefaultController<Uint8Array>;
  let outgoing!: WritableStreamDefaultController;

  const granted = () => {
    if ((incoming.desiredSize ?? 0) <= 0) return;
    const callbacks = unread;
    unread = [];
    for (const callback of callbacks) callback();
  };
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    const lost = new TypeError("the connection to the server closed");
    if (!serverEnded) incoming.error(lost);
    outgoing.error(lost);
    unread = [];
    resumed?.();
    emit("close");
  };
  const finishWhenDone = () => {
    if (appEnded && serverEnded) destroy();
  };

  const readable = new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        incoming = controller;
      },
      pull: granted,
      cancel: destroy,
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
  );
  const writable = new WritableStream<Uint8Array>({
    start: (controller) => {
      outgoing = controller;
    },
    write: async (chunk) => {
      while (paused && !destroyed) {
        await new Promise<void>((resolve) => {
          resumed = resolve;
        });
      }
      if (destroyed) throw new TypeError("the connection to the server closed");
      for (const listener of listeners.data) listener(chunk);
    },
    close: () => {
      appEnded = true;
      emit("end");
      finishWhenDone();
    },
    abort: destroy,
  });

  const socket: ProxiedSocket = {
    write: (bytes, callback) => {
      if (destroyed || serverEnded) return;
      unread.push(callback);
      incoming.enqueue(bytes);
      granted();
    },
    end: () => {
      if (destroyed || serverEnded) return;
      serverEnded = true;
      incoming.close();
      finishWhenDone();
    },
    destroy,
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
      const wake = resumed;
      resumed = undefined;
      wake?.();
    },
    get destroyed() {
      return destroyed;
    },
    on: (event: keyof typeof listeners, listener: (chunk: Uint8Array) => void) => {
      (listeners[event] as Array<(chunk: Uint8Array) => void>).push(listener);
    },
  };
  return { socket, duplex: { readable, writable, destroy } };
}
