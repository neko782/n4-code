// @effect-diagnostics nodeBuiltinImport:off - Drives a mux session over an in-memory connection.
import * as NodeEvents from "node:events";

import type { TlsConnection } from "@t3tools/n4-tls";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { MuxSession, type MuxStream } from "./mux.ts";
import { decodeFrame, encodeFrame, encodeUint32, FrameType, STREAM_WINDOW } from "./protocol.ts";
import { bridgeSocket, type ProxiedSocket } from "./proxyCore.ts";

const sessions: MuxSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

/** A gateway session whose writes go nowhere, with the stream a client opened on it. */
function gatewayStream() {
  const connection = {
    write: () => undefined,
    close: () => undefined,
    onData: undefined,
    onClose: undefined,
  } as unknown as TlsConnection;
  let opened: MuxStream | undefined;
  const session = new MuxSession({
    role: "gateway",
    connection,
    onStream: (stream) => (opened = stream),
  });
  sessions.push(session);
  session.receive(encodeFrame(FrameType.Open, 1));
  return { session, stream: opened! };
}

const credit = (amount: number) => encodeFrame(FrameType.Credit, 1, encodeUint32(amount));

describe("mux send credit", () => {
  it("accepts credit back for bytes it sent", () => {
    const { session, stream } = gatewayStream();
    stream.write(new Uint8Array(1000));
    session.receive(credit(1000));
    expect(session.isClosed).toBe(false);
  });

  it("closes the session when the peer grants more than a window", () => {
    const { session } = gatewayStream();
    session.receive(credit(1));
    expect(session.isClosed).toBe(true);
  });

  it("closes the session when credit would pass a window after a write", () => {
    const { session, stream } = gatewayStream();
    stream.write(new Uint8Array(1000));
    session.receive(credit(1000 + STREAM_WINDOW));
    expect(session.isClosed).toBe(true);
  });
});

class FakeSocket extends NodeEvents.EventEmitter implements ProxiedSocket {
  paused = false;
  destroyed = false;
  write(_bytes: Uint8Array, callback: () => void) {
    callback();
    return true;
  }
  end() {}
  destroy() {
    this.destroyed = true;
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
}

describe("bridged socket backpressure", () => {
  it("pauses while the carrier is full, even when the stream window frees up", () => {
    const { stream } = gatewayStream();
    const socket = new FakeSocket();
    let full = true;
    let drained: (() => void) | undefined;
    bridgeSocket(stream, socket, {
      full: (resume) => {
        if (!full) return false;
        drained = resume;
        return true;
      },
    });
    socket.emit("data", new Uint8Array(100));
    expect(socket.paused).toBe(true);
    stream.onDrain?.();
    expect(socket.paused).toBe(true);
    full = false;
    drained?.();
    expect(socket.paused).toBe(false);
  });

  it("stays paused on a full window after the carrier drains", () => {
    const { stream } = gatewayStream();
    const socket = new FakeSocket();
    let drained: (() => void) | undefined;
    bridgeSocket(stream, socket, {
      full: (resume) => {
        drained = resume;
        return true;
      },
    });
    socket.emit("data", new Uint8Array(STREAM_WINDOW + 1));
    expect(socket.paused).toBe(true);
    drained?.();
    expect(socket.paused).toBe(true);
  });
});

describe("staying open across a pause", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A session on a fake clock; `pings` are the bodies it asked the peer to echo. */
  function pausable(role: "client" | "gateway") {
    vi.useFakeTimers();
    const pings: Uint8Array[] = [];
    const connection = {
      write: (message: Uint8Array) => {
        const frame = decodeFrame(message.subarray(4));
        if (frame.type === FrameType.Ping) pings.push(frame.body);
      },
      close: () => undefined,
    } as unknown as TlsConnection;
    const session = new MuxSession({ role, connection });
    sessions.push(session);
    const pong = (body = pings.at(-1)!) =>
      session.receive(encodeFrame(FrameType.Pong, 0, new Uint8Array(body)));
    /** Time passes with no timer running, as in a suspended app. */
    const pause = (ms: number) => vi.setSystemTime(vi.getMockedSystemTime()!.getTime() + ms);
    return { session, pings, pong, pause };
  }

  it("keeps a session whose peer answers the check", async () => {
    const { session, pong } = pausable("client");
    const alive = session.check();
    pong();
    expect(await alive).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(session.isClosed).toBe(false);
  });

  it("closes a session that only delivers older answers", async () => {
    const { session, pong } = pausable("client");
    const alive = session.check();
    pong(new Uint8Array(0));
    vi.advanceTimersByTime(2_000);
    expect(await alive).toBe(false);
    expect(session.isClosed).toBe(true);
  });

  it("asks again when paused during a check", async () => {
    const { session, pings, pong, pause } = pausable("client");
    const alive = session.check();
    pause(60_000);
    vi.advanceTimersByTime(2_000);
    expect(session.isClosed).toBe(false);
    expect(pings).toHaveLength(2);
    pong();
    expect(await alive).toBe(true);
  });

  it("checks after a long pause instead of calling it silence", () => {
    const { session, pong, pause } = pausable("client");
    pause(600_000);
    vi.advanceTimersByTime(20_000);
    expect(session.isClosed).toBe(false);
    pong();
    vi.advanceTimersByTime(2_000);
    expect(session.isClosed).toBe(false);
  });

  it("still closes a client whose peer went silent", () => {
    const { session } = pausable("client");
    vi.advanceTimersByTime(60_000);
    expect(session.isClosed).toBe(true);
  });

  it("lets a gateway wait minutes for a paused phone, pinging it", () => {
    const { session, pings } = pausable("gateway");
    vi.advanceTimersByTime(290_000);
    expect(session.isClosed).toBe(false);
    expect(pings.length).toBeGreaterThan(10);
    vi.advanceTimersByTime(30_000);
    expect(session.isClosed).toBe(true);
  });
});
