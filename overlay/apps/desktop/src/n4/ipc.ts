import {
  N4ForgetServerInput,
  N4PairServerInput,
  N4PairServerResult,
  N4ProxyMove,
} from "@t3tools/n4-gateway/desktop";
import { session, webContents } from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import {
  N4_FORGET_SERVER_CHANNEL,
  N4_IDENTITY_FINGERPRINT_CHANNEL,
  N4_PAIR_SERVER_CHANNEL,
  N4_PAIRING_CODE_CHANNEL,
  N4_PROXY_MOVES_CHANNEL,
  N4_SETTLE_PROXY_MOVES_CHANNEL,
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
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: N4_PROXY_MOVES_CHANNEL,
      payload: Schema.Struct({}),
      result: Schema.Array(N4ProxyMove),
      handler: Effect.fn("desktop.ipc.n4.proxyMoves")(function* () {
        return yield* remotes.proxyMoves;
      }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: N4_SETTLE_PROXY_MOVES_CHANNEL,
      payload: Schema.Struct({ moves: Schema.Array(N4ProxyMove) }),
      result: Schema.Void,
      handler: Effect.fn("desktop.ipc.n4.settleProxyMoves")(function* ({ moves }) {
        yield* remotes.settleProxyMoves(moves);
      }),
    }),
  );
  // Before any window loads: the app's saved address for a server must never reach a loopback
  // port whose proxy this app doesn't run. Upstream registers no onBeforeRequest on this session.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    void remotes.blocksRequest(details.url).then(
      (cancel) => callback({ cancel }),
      () => callback({ cancel: true }),
    );
  });
  yield* remotes.startSaved.pipe(Effect.forkDetach);
});
