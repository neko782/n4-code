import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { N4Control } from "./control.ts";

/** Finds cloudflared, installing the pinned release when allowed; the server hook adapts it. */
export class N4Cloudflared extends Context.Service<
  N4Cloudflared,
  {
    /** The binary and the environment to start it with. */
    readonly executable: Effect.Effect<
      Option.Option<{ readonly path: string; readonly env: Record<string, string | undefined> }>
    >;
  }
>()("@t3tools/n4-gateway/server/tunnel/N4Cloudflared") {}

const TunnelConfig = Config.all({
  mode: Config.Literals(["quick", "off"], "N4_TUNNEL").pipe(Config.withDefault("quick" as const)),
  token: Config.Redacted("N4_TUNNEL_TOKEN").pipe(Config.option),
  hostname: Config.String("N4_TUNNEL_HOSTNAME").pipe(Config.option),
  publicUrls: Config.String("N4_PUBLIC_URL").pipe(Config.withDefault("")),
});

const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const REGISTERED = /\bRegistered tunnel connection\b/i;
const FORCE_KILL_AFTER = Duration.seconds(5);
// A connector that stayed up this long was healthy, so its next crash restarts without delay.
const STABLE_UPTIME = Duration.minutes(1);
const MAX_RESTART_DELAY = Duration.minutes(1);

/** `wss://host` for a bare hostname or an http(s) URL, the form devices dial. */
export const gatewayUrlForHost = (value: string): string => {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (/^wss?:\/\//.test(trimmed)) return trimmed;
  if (/^https:\/\//.test(trimmed)) return `wss://${trimmed.slice("https://".length)}`;
  if (/^http:\/\//.test(trimmed)) return `ws://${trimmed.slice("http://".length)}`;
  return `wss://${trimmed}`;
};

/**
 * Keeps the gateway reachable outside the LAN: a Cloudflare quick tunnel by default, the user's
 * named tunnel when given its token and hostname, plus any address set in `N4_PUBLIC_URL`. The
 * tunnel only carries TLS records, so Cloudflare sees ciphertext.
 */
export const runTunnel = Effect.fn("N4Tunnel.run")(function* (gatewayPort: number) {
  const config = yield* TunnelConfig;
  const control = yield* N4Control;
  const fixed = config.publicUrls
    .split(",")
    .map((url) => url.trim())
    .filter((url) => url.length > 0)
    .map(gatewayUrlForHost);
  const named = Option.isSome(config.token);
  const enabled = named ? Option.isSome(config.hostname) : config.mode !== "off";
  const tunnelUrl = yield* Ref.make<string | null>(null);
  // Until the tunnel reports its URL, new pairing codes wait for it.
  const starting = yield* Ref.make(enabled);
  const publish = Effect.gen(function* () {
    const url = yield* Ref.get(tunnelUrl);
    yield* control.setPublicUrls(url === null ? fixed : [url, ...fixed], yield* Ref.get(starting));
  });
  yield* publish;

  if (named && Option.isNone(config.hostname)) {
    yield* Effect.logWarning("N4_TUNNEL_TOKEN needs N4_TUNNEL_HOSTNAME; the tunnel is off");
    return;
  }
  if (!enabled) return;

  const cloudflared = yield* N4Cloudflared;
  const executable = yield* cloudflared.executable;
  if (Option.isNone(executable)) {
    yield* Ref.set(starting, false);
    yield* publish;
    yield* Effect.logWarning(
      "cloudflared is unavailable; the N4 gateway is reachable on the LAN only",
    );
    return;
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = {
    ...executable.value.env,
    // Ask the edge for post-quantum key agreement unless the user chose otherwise.
    ...(executable.value.env.TUNNEL_POST_QUANTUM?.trim() ? {} : { TUNNEL_POST_QUANTUM: "true" }),
    ...(Option.isSome(config.token) ? { TUNNEL_TOKEN: Redacted.value(config.token.value) } : {}),
  };
  const args = named
    ? ["tunnel", "--no-autoupdate", "run"]
    : ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${gatewayPort}`];
  const namedUrl = Option.map(config.hostname, gatewayUrlForHost);

  const runOnce = Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(executable.value.path, args, {
          detached: false,
          forceKillAfter: FORCE_KILL_AFTER,
          env,
          shell: false,
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      yield* Effect.logInfo("N4 tunnel starting", { pid: Number(child.pid), named });
      yield* child.all.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const quick = named ? undefined : QUICK_TUNNEL_URL.exec(line)?.[0];
          if (quick !== undefined) {
            return Ref.set(tunnelUrl, gatewayUrlForHost(quick)).pipe(
              Effect.andThen(Ref.set(starting, false)),
              Effect.andThen(publish),
            );
          }
          if (named && REGISTERED.test(line)) {
            return Ref.set(tunnelUrl, Option.getOrNull(namedUrl)).pipe(
              Effect.andThen(Ref.set(starting, false)),
              Effect.andThen(publish),
            );
          }
          return Effect.void;
        }),
      );
      return yield* child.exitCode;
    }),
  );

  const restartDelay = yield* Ref.make(0);
  return yield* Effect.forever(
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const exit = yield* Effect.result(runOnce);
      yield* Ref.set(tunnelUrl, null);
      yield* Ref.set(starting, true);
      yield* publish;
      const uptimeMillis = (yield* Clock.currentTimeMillis) - started;
      const delay = yield* Ref.updateAndGet(restartDelay, (current) =>
        uptimeMillis >= Duration.toMillis(STABLE_UPTIME)
          ? 0
          : Math.min(Math.max(current * 2, 1000), Duration.toMillis(MAX_RESTART_DELAY)),
      );
      yield* Effect.logWarning("N4 tunnel exited; restarting", { exit, uptimeMillis, delay });
      yield* Effect.sleep(Duration.millis(delay));
    }),
  );
});
