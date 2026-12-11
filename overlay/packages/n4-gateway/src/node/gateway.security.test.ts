// @effect-diagnostics nodeBuiltinImport:off - Exercises real loopback sockets end to end.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { randomBytes } from "@noble/hashes/utils.js";
import { connectTls, type TlsBackend } from "@t3tools/n4-tls";
import { backends } from "@t3tools/n4-tls/testkit";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import { pairClient, type AuthorizedPeer, type PairingContext } from "../handshake.ts";
import type { CarrierSocket } from "../mux.ts";
import { encodeJson, PAIRING_PATH_PREFIX } from "../pairing.ts";
import { startGateway, type RunningGateway } from "./gateway.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const DEVICE_ID = "0b6f3c9e-5a7d-4e21-9c3b-2f8a1d4e6b70";

async function startUpstream() {
  const server = NodeHttp.createServer((_request, response) => response.end("upstream"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return (server.address() as NodeNet.AddressInfo).port;
}

function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { perMessageDeflate: false });
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

/** Without the gateway dropping it, this never settles and the test times out. */
const closed = (socket: WebSocket) =>
  new Promise<void>((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) resolve();
    else socket.once("close", () => resolve());
  });

/**
 * A client that sends its ClientHello, then holds its Finished back until `release`, as a revoked
 * device would to carry a handshake across the owner's revoke or pause.
 */
async function parkHandshake(port: number, backend: TlsBackend, psk: Uint8Array) {
  const socket = await openWebSocket(`ws://127.0.0.1:${port}/`);
  socket.binaryType = "arraybuffer";
  cleanups.push(() => socket.terminate());
  let sent = 0;
  let hold = true;
  const held: Uint8Array[] = [];
  let parked!: () => void;
  const finishedHeld = new Promise<void>((resolve) => (parked = resolve));
  const connection = connectTls({
    backend,
    identity: DEVICE_ID,
    psk,
    carrier: {
      send: (bytes) => {
        if (sent++ === 0 || !hold) {
          socket.send(bytes);
          return;
        }
        held.push(bytes.slice());
        parked();
      },
      close: () => socket.close(),
    },
  });
  connection.secure.catch(() => undefined);
  socket.on("message", (data: ArrayBuffer) => connection.receive(new Uint8Array(data)));
  await finishedHeld;
  return {
    socket,
    release: () => {
      hold = false;
      for (const bytes of held.splice(0)) {
        if (socket.readyState === WebSocket.OPEN) socket.send(bytes);
      }
    },
  };
}

describe.each(backends().map((backend) => ({ backend, name: backend.name })))(
  "gateway security: $name",
  ({ backend }) => {
    async function setup() {
      const upstreamPort = await startUpstream();
      const psk = new Uint8Array(32).fill(3);
      const state = { allowed: true as boolean, psk };
      const confirmed: string[] = [];
      const gateway: RunningGateway = await startGateway({
        host: "127.0.0.1",
        port: 0,
        upstreamPort,
        backend,
        authorize: (identity): AuthorizedPeer | undefined =>
          state.allowed && identity === DEVICE_ID
            ? { psk: state.psk, onConfirmed: () => confirmed.push(identity) }
            : undefined,
      });
      cleanups.push(gateway.close);
      return { gateway, psk, state, confirmed };
    }

    describe("a handshake held open across a revoke or pause", () => {
      it("still gets a session while the device stays authorized", async () => {
        const { gateway, psk, confirmed } = await setup();
        const parked = await parkHandshake(gateway.port, backend, psk);
        parked.release();
        await expect.poll(() => gateway.connectedDevices()).toEqual([DEVICE_ID]);
        expect(confirmed).toEqual([DEVICE_ID]);
      });

      it("is dropped by the revoke itself", async () => {
        const { gateway, psk, state, confirmed } = await setup();
        const parked = await parkHandshake(gateway.port, backend, psk);
        state.allowed = false;
        gateway.closeSessions((id) => id === DEVICE_ID);
        await closed(parked.socket);
        parked.release();
        expect(gateway.connectedDevices()).toEqual([]);
        expect(confirmed).toEqual([]);
      });

      it("is refused once it finishes during a pause", async () => {
        const { gateway, psk, state, confirmed } = await setup();
        const parked = await parkHandshake(gateway.port, backend, psk);
        // Paused: authorize refuses, and no closeSessions reaches this handshake.
        state.allowed = false;
        parked.release();
        await closed(parked.socket);
        expect(gateway.connectedDevices()).toEqual([]);
        expect(confirmed).toEqual([]);
      });

      it("is refused when the device was re-paired with another key meanwhile", async () => {
        const { gateway, psk, state, confirmed } = await setup();
        const parked = await parkHandshake(gateway.port, backend, psk);
        state.psk = new Uint8Array(32).fill(4);
        parked.release();
        await closed(parked.socket);
        expect(gateway.connectedDevices()).toEqual([]);
        expect(confirmed).toEqual([]);
      });
    });

    it("keeps a pairing past its handshake when new connections flood the pairing path", async () => {
      const upstreamPort = await startUpstream();
      const lookupId = "lookup";
      const pairingIdentity = "pairing-identity";
      const pairingPsk = new Uint8Array(32).fill(9);
      let deciding!: (context: PairingContext) => void;
      const ownerDeciding = new Promise<PairingContext>((resolve) => (deciding = resolve));
      let answered!: () => void;
      const gateway = await startGateway({
        host: "127.0.0.1",
        port: 0,
        upstreamPort,
        backend,
        authorize: () => undefined,
        pairing: (id) =>
          id === lookupId
            ? {
                identity: pairingIdentity,
                psk: pairingPsk,
                claim: async () => true,
                handle: (_request, context) => {
                  deciding(context);
                  return new Promise<void>((resolve) => (answered = resolve));
                },
              }
            : undefined,
      });
      cleanups.push(gateway.close);
      const url = `ws://127.0.0.1:${gateway.port}${PAIRING_PATH_PREFIX}${lookupId}`;
      const paired = pairClient({
        socket: new WebSocket(url, { perMessageDeflate: false }) as unknown as CarrierSocket,
        backend,
        randomBytes,
        identity: pairingIdentity,
        psk: pairingPsk,
        name: "Test phone",
        save: async (reply) => reply,
      });
      const context = await ownerDeciding;
      // Anyone who knows the lookup id can open sockets on its path while the owner decides.
      const flood = await Promise.all(Array.from({ length: 12 }, () => openWebSocket(url)));
      cleanups.push(() => {
        for (const socket of flood) socket.terminate();
      });
      await expect
        .poll(() => flood.some((socket) => socket.readyState !== WebSocket.OPEN))
        .toBe(true);
      expect(await context.deliver(encodeJson({ deviceId: DEVICE_ID }))).toBe(true);
      answered();
      expect(await paired).toEqual({ deviceId: DEVICE_ID });
    });
  },
);
