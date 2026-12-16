import { describe, expect, it } from "vite-plus/test";

import type { TlsBackend } from "@t3tools/n4-tls";

import type { CarrierSocket } from "./mux.ts";
import {
  movedRemote,
  pendingProxyMoves,
  remoteAnswersAt,
  remoteSessionOptions,
  settleProxyMoves,
  type SavedRemote,
} from "./remote.ts";

const remote: SavedRemote = {
  deviceId: "00000000-0000-4000-8000-000000000000",
  serverName: "Box",
  psk: "00".repeat(32),
  directoryKey: "11".repeat(32),
  gatewayUrl: "ws://old.example:3774/",
  port: 0,
};

const make = (found: ReadonlyArray<string>, moved: string[]) =>
  remoteSessionOptions({
    remote,
    backend: {} as TlsBackend,
    createSocket: () => ({}) as CarrierSocket,
    locate: async () => found,
    onMoved: (url) => moved.push(url),
  });

describe("remoteSessionOptions", () => {
  it("doesn't persist or use a located address until a handshake there succeeds", async () => {
    const moved: string[] = [];
    const options = make(["ws://new.example:3774/"], moved);
    expect(await options.relocate!(remote.gatewayUrl)).toEqual(["ws://new.example:3774/"]);
    expect(moved).toEqual([]);
    expect(await (options.url as () => string)()).toBe(remote.gatewayUrl);

    options.onRelocated!("ws://new.example:3774/");
    expect(moved).toEqual(["ws://new.example:3774/"]);
    expect(await (options.url as () => string)()).toBe("ws://new.example:3774/");
  });

  it("offers no address that just failed", async () => {
    const moved: string[] = [];
    const options = make([remote.gatewayUrl, "ws://lan.example:3774/"], moved);
    expect(await options.relocate!(remote.gatewayUrl)).toEqual(["ws://lan.example:3774/"]);
    expect(moved).toEqual([]);
  });
});

describe("proxy moves", () => {
  it("keeps every port a proxy left until the app moves off it", () => {
    const once = movedRemote({ ...remote, port: 4000 }, 5000);
    const twice = movedRemote(once, 6000);
    expect(twice).toMatchObject({ port: 6000, formerPorts: [4000, 5000] });
    expect([4000, 5000, 6000].every((port) => remoteAnswersAt(twice, port))).toBe(true);
    expect(remoteAnswersAt(twice, 7000)).toBe(false);

    const moves = pendingProxyMoves([twice]);
    expect(moves).toEqual([
      { from: "http://127.0.0.1:4000", to: "http://127.0.0.1:6000" },
      { from: "http://127.0.0.1:5000", to: "http://127.0.0.1:6000" },
    ]);
    const half = settleProxyMoves(twice, [moves[0]!]);
    expect(half.formerPorts).toEqual([5000]);
    // A settlement for an older destination doesn't drop a port the app may still name.
    expect(
      settleProxyMoves(half, [{ from: "http://127.0.0.1:5000", to: "http://127.0.0.1:9" }]),
    ).toBe(half);
    const done = settleProxyMoves(half, [moves[1]!]);
    expect(done).toEqual({ ...remote, port: 6000 });
    expect("formerPorts" in done).toBe(false);
  });
});
