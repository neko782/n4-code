// @effect-diagnostics nodeBuiltinImport:off - Holds loopback ports the way a squatting process would.
import * as NodeNet from "node:net";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { listenForRemote } from "../remote.ts";
import { startRemoteProxy } from "./remote.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Another local process listening on a loopback port. */
async function squat(port = 0): Promise<number> {
  const server = NodeNet.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  return (server.address() as NodeNet.AddressInfo).port;
}

const remote = (port: number) => ({
  deviceId: "00000000-0000-4000-8000-000000000000",
  serverName: "Box",
  psk: "00".repeat(32),
  directoryKey: "11".repeat(32),
  gatewayUrl: "ws://127.0.0.1:1/",
  port,
});

describe("the loopback proxy of a saved server", () => {
  it("keeps its saved port when it is free", async () => {
    const port = await squat();
    await cleanups.pop()!();
    const proxy = await startRemoteProxy({ remote: remote(port) });
    cleanups.push(proxy.close);
    expect(proxy).toMatchObject({ port, moved: false, origin: `http://127.0.0.1:${port}` });
  });

  it("never reports a port another process holds as its own", async () => {
    const taken = await squat();
    const proxy = await startRemoteProxy({
      remote: remote(taken),
      attempts: 2,
      retryDelayMs: 1,
    });
    cleanups.push(proxy.close);
    expect(proxy.moved).toBe(true);
    expect(proxy.port).not.toBe(taken);
    expect(proxy.origin).toBe(`http://127.0.0.1:${proxy.port}`);
  });

  it("waits for a port its previous run is still releasing", async () => {
    let calls = 0;
    const { proxy, moved } = await listenForRemote(
      async (port) => {
        calls++;
        if (calls < 3) throw new Error("EADDRINUSE");
        return { port };
      },
      4242,
      { attempts: 3, retryDelayMs: 1 },
    );
    expect({ port: proxy.port, moved, calls }).toEqual({ port: 4242, moved: false, calls: 3 });
  });

  it("fails when it can't listen at all", async () => {
    await expect(
      listenForRemote(
        async () => {
          throw new Error("no sockets");
        },
        4242,
        { attempts: 1 },
      ),
    ).rejects.toThrow("no sockets");
  });
});
