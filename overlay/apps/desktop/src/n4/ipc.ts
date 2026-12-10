import {
  N4ForgetServerInput,
  N4PairServerInput,
  N4PairServerResult,
} from "@t3tools/n4-gateway/desktop";
import { webContents } from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import {
  N4_FORGET_SERVER_CHANNEL,
  N4_IDENTITY_FINGERPRINT_CHANNEL,
  N4_PAIR_SERVER_CHANNEL,
  N4_PAIRING_CODE_CHANNEL,
} from "./channels.ts";
import * as DesktopN4Remotes from "./DesktopN4Remotes.ts";

/** Registers the N4 IPC methods and reopens the proxies of saved servers in the background. */
export const installN4Desktop = Effect.fn("desktop.n4.install")(function* () {
  // Optional so upstream's app tests, which don't build N4 layers, still type and run.
  const found = yield* Effect.serviceOption(DesktopN4Remotes.DesktopN4Remotes);
  if (Option.isNone(found)) return;
  const remotes = found.value;
  const ipc = yield* DesktopIpc.DesktopIpc;
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: N4_PAIR_SERVER_CHANNEL,
      payload: N4PairServerInput,
      result: N4PairServerResult,
      handler: Effect.fn("desktop.ipc.n4.pairServer")(function* (input, event) {
        const { requestId } = input;
        return yield* remotes.pair(input, (code) => {
          if (requestId === undefined || event === undefined) return;
          const sender = webContents.fromId(event.sender.id);
          if (sender && !sender.isDestroyed()) {
            sender.send(N4_PAIRING_CODE_CHANNEL, { requestId, code });
          }
        });
      }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: N4_FORGET_SERVER_CHANNEL,
      payload: N4ForgetServerInput,
      result: Schema.Void,
      handler: Effect.fn("desktop.ipc.n4.forgetServer")(function* ({ httpBaseUrl }) {
        yield* remotes.forget(httpBaseUrl);
      }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: N4_IDENTITY_FINGERPRINT_CHANNEL,
      payload: N4ForgetServerInput,
      result: Schema.NullOr(Schema.String),
      handler: Effect.fn("desktop.ipc.n4.identityFingerprint")(function* ({ httpBaseUrl }) {
        return yield* remotes.identityFingerprint(httpBaseUrl);
      }),
    }),
  );
  yield* remotes.startSaved.pipe(Effect.forkDetach);
});
