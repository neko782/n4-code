// @effect-diagnostics nodeBuiltinImport:off - Announces to a stand-in directory over a real socket.
import * as NodeHttp from "node:http";

import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { verifyMeetAnnounce } from "../meet.ts";
import { N4Secrets } from "./devices.ts";
import { layerMeet, N4Meet, nextMeetSeq } from "./meet.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Keeps only strictly newer writes per id, like the Worker, and records every answer. */
async function startDirectory() {
  const latest = new Map<string, number>();
  const answers: Array<{ seq: number; status: number }> = [];
  const server = NodeHttp.createServer((request, response) => {
    const id = /^\/v1\/([0-9a-f]{32})$/.exec(request.url ?? "")?.[1] ?? "";
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const announce = verifyMeetAnnounce(id, new Uint8Array(Buffer.concat(chunks)));
      if (!announce) return void response.writeHead(403).end();
      const status = announce.seq > (latest.get(id) ?? 0) ? 204 : 409;
      if (status === 204) latest.set(id, announce.seq);
      answers.push({ seq: announce.seq, status });
      response.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, answers };
}

const memorySecrets = (store: Map<string, Uint8Array>) =>
  Layer.succeed(
    N4Secrets,
    N4Secrets.of({
      get: (name) => Effect.succeed(Option.fromNullishOr(store.get(name))),
      set: (name, value) => Effect.sync(() => void store.set(name, value)),
      getOrCreateRandom: () => Effect.die("unused"),
    }),
  );

const announceTwice = (url: string, store: Map<string, Uint8Array>) =>
  Effect.gen(function* () {
    const meet = yield* N4Meet;
    const subject = { kind: "directory", secret: new Uint8Array(32).fill(7) } as const;
    yield* meet.announce(subject, ["https://a.example"], Duration.days(30));
    yield* meet.announce(subject, ["https://b.example"], Duration.days(30));
  }).pipe(
    Effect.provide(
      layerMeet.pipe(
        Layer.provide(memorySecrets(store)),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { N4_MEET_URL: url } }))),
      ),
    ),
    Effect.runPromise,
  );

describe("n4-meet sequence numbers", () => {
  it("advance past the clock and the last write", () => {
    expect(nextMeetSeq(0, 1_000)).toBe(1_000);
    expect(nextMeetSeq(1_000, 1_000)).toBe(1_001);
    expect(nextMeetSeq(5_000, 1_000)).toBe(5_001);
  });

  it("keep being accepted after the clock goes back, across restarts", async () => {
    const directory = await startDirectory();
    const store = new Map<string, Uint8Array>();

    await announceTwice(directory.url, store);
    // A previous run whose clock read 2100 left its counter behind.
    const ahead = Date.UTC(2100, 0, 1);
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt(ahead));
    store.set("n4-meet-seq", bytes);
    await announceTwice(directory.url, store);
    // And a restart picks up where it left off.
    await announceTwice(directory.url, store);

    expect(directory.answers.map((answer) => answer.status)).toEqual([
      204, 204, 204, 204, 204, 204,
    ]);
    expect(directory.answers.slice(2).map((answer) => answer.seq)).toEqual([
      ahead + 1,
      ahead + 2,
      ahead + 3,
      ahead + 4,
    ]);
  });
});
