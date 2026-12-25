import { EnvironmentHttpForbiddenError } from "@t3tools/contracts/environmentConnectHttp";
import { isN4Build } from "@t3tools/n4-build";
import { parseN4SessionLabel } from "@t3tools/n4-gateway";
import * as Effect from "effect/Effect";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

/**
 * Guards upstream's pairing-credential route in N4 builds. A paired N4 device pairs others only
 * through N4's own flow, which records it as their parent so revoking it revokes them; a
 * credential minted here would outlive its revocation, since upstream doesn't record who issued
 * it. Labels naming an N4 device are N4's own, so nobody may give one to an upstream credential.
 */
export const refuseN4DevicePairingCredential = Effect.fn("n4.refuseDevicePairingCredential")(
  function* (
    auth: Pick<EnvironmentAuth.EnvironmentAuth["Service"], "listSessions">,
    caller: { readonly sessionId: string },
    label: string | undefined,
  ) {
    if (!isN4Build()) return;
    if (parseN4SessionLabel(label)) {
      return yield* new EnvironmentHttpForbiddenError({
        message: "That label is reserved for devices paired with N4.",
      });
    }
    const sessions = yield* auth.listSessions();
    const session = sessions.find((candidate) => candidate.sessionId === caller.sessionId);
    if (parseN4SessionLabel(session?.client.label)) {
      return yield* new EnvironmentHttpForbiddenError({
        message: "A paired device can only pair others with an N4 pairing code.",
      });
    }
  },
);
