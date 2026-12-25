import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { n4SessionLabel } from "@t3tools/n4-gateway";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { refuseN4DevicePairingCredential } from "./devicePairing.ts";

const setN4Build = (value: string | undefined) => {
  if (value === undefined) delete process.env.N4_BUILD;
  else process.env.N4_BUILD = value;
};

const DEVICE_LABEL = n4SessionLabel("Phone", "0123 4567 89ab cdef");

const auth = (labels: Record<string, string>) => ({
  listSessions: () =>
    Effect.succeed(
      Object.entries(labels).map(([sessionId, label]) => ({
        sessionId: AuthSessionId.make(sessionId),
        subject: "one-time-token",
        role: "client" as const,
        scopes: [],
        method: "bearer-access-token" as const,
        client: { label, deviceType: "mobile" as const },
        issuedAt: DateTime.makeUnsafe(0),
        expiresAt: DateTime.makeUnsafe(0),
        lastConnectedAt: null,
        connected: false,
        current: false,
      })),
    ) as unknown as ReturnType<EnvironmentAuth.EnvironmentAuth["Service"]["listSessions"]>,
});

describe("refuseN4DevicePairingCredential", () => {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.N4_BUILD;
    setN4Build("1");
  });
  afterEach(() => setN4Build(previous));

  const sessions = auth({ phone: DEVICE_LABEL, laptop: "Laptop" });

  it.effect("refuses a paired N4 device's session", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        refuseN4DevicePairingCredential(sessions, { sessionId: "phone" }, "Tablet"),
      );
      expect(refused._tag).toBe("EnvironmentHttpForbiddenError");
    }),
  );

  it.effect("refuses an N4 device label on an upstream credential", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        refuseN4DevicePairingCredential(sessions, { sessionId: "laptop" }, DEVICE_LABEL),
      );
      expect(refused._tag).toBe("EnvironmentHttpForbiddenError");
    }),
  );

  it.effect("lets other sessions pair, and does nothing outside N4 builds", () =>
    Effect.gen(function* () {
      yield* refuseN4DevicePairingCredential(sessions, { sessionId: "laptop" }, "Tablet");
      yield* refuseN4DevicePairingCredential(sessions, { sessionId: "laptop" }, undefined);
      yield* Effect.sync(() => setN4Build("0"));
      yield* refuseN4DevicePairingCredential(sessions, { sessionId: "phone" }, DEVICE_LABEL);
    }),
  );
});
