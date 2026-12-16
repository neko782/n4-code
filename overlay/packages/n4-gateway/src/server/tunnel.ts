import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { canReach, cloudflaredConnected, probeGateway } from "../node/probe.ts";
import type { N4PublicReach } from "../api.ts";
import { isReachPending, N4Control, TUNNEL_READY_WINDOW } from "./control.ts";

/** Finds cloudflared, installing the pinned release when allowed; the server hook adapts it. */
export class N4Cloudflared extends Context.Service<
  N4Cloudflared,
  {
    /** The binary and the environment to start it with. `onInstall` runs before a download. */
    readonly executable: (
      onInstall: Effect.Effect<void>,
    ) => Effect.Effect<
      Option.Option<{ readonly path: string; readonly env: Record<string, string | undefined> }>
    >;
  }
>()("@t3tools/n4-gateway/server/tunnel/N4Cloudflared") {}

/** Whether a WebSocket dialled to `url`, at `connectHost` when given, reaches the gateway. */
export class N4TunnelProbe extends Context.Reference<
  (url: string, connectHost: string | undefined) => Effect.Effect<boolean>
>("@t3tools/n4-gateway/server/tunnel/N4TunnelProbe", {
  defaultValue: () => (url, connectHost) =>
    Effect.promise((signal) => probeGateway(url, { connectHost, signal })),
}) {}

/** Whether the cloudflared serving metrics at this address holds a connection to the edge. */
export class N4TunnelConnected extends Context.Reference<
  (metricsAddress: string) => Effect.Effect<boolean>
>("@t3tools/n4-gateway/server/tunnel/N4TunnelConnected", {
  defaultValue: () => (metricsAddress) =>
    Effect.promise((signal) => cloudflaredConnected(metricsAddress, signal)),
}) {}

/** Whether this machine can reach Cloudflare at all, so a failing tunnel is the tunnel's fault. */
export class N4TunnelOnline extends Context.Reference<Effect.Effect<boolean>>(
  "@t3tools/n4-gateway/server/tunnel/N4TunnelOnline",
  {
    defaultValue: () =>
      Effect.promise((signal) => canReach(QUICK_TUNNEL_EDGE, QUICK_TUNNEL_EDGE_PORT, signal)),
  },
) {}

const TunnelConfig = Config.all({
  mode: Config.Literals(["quick", "off"], "N4_TUNNEL").pipe(Config.withDefault("quick" as const)),
  token: Config.Redacted("N4_TUNNEL_TOKEN").pipe(Config.option),
  hostname: Config.String("N4_TUNNEL_HOSTNAME").pipe(Config.option),
  publicUrls: Config.String("N4_PUBLIC_URL").pipe(Config.withDefault("")),
});

// Not api.trycloudflare.com, which cloudflared names when it can't get a tunnel.
const QUICK_TUNNEL_URL = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/;
// Until a new quick tunnel works, its hostname does not exist, and resolvers may remember that for
// a minute, including one the phone shares. Cloudflare's edge routes by name whatever address was
// dialled, so the probe dials this one and never looks the new name up.
const QUICK_TUNNEL_EDGE = "trycloudflare.com";
const QUICK_TUNNEL_EDGE_PORT = 443;
const PROBE_INTERVAL = Duration.seconds(2);
// Once new codes no longer wait, the probe only keeps the status honest.
const LATE_PROBE_INTERVAL = Duration.seconds(30);
// cloudflared can stay up after losing the edge (say, across a VPN reconnect) while its quick
// tunnel's hostname stops existing. A confirmed tunnel that fails this many probes in a row is
// restarted. Before a probe ever worked, failing proves nothing: the probe may not work here, or
// Cloudflare may be slow to create the hostname, and a restart would begin that wait again. Such a
// quick tunnel is restarted only when cloudflared itself says this often it has no connection.
// Nothing counts while this machine is offline: Cloudflare keeps the hostname of a tunnel that is
// away for minutes, cloudflared reconnects to it, and a new hostname can take 20 minutes to exist.
const STALLED_AFTER_FAILURES = 3;
const METRICS_ADDRESS = /\bStarting metrics server on (\S+)\/metrics\b/;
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
 * Keeps the gateway reachable outside the LAN: a quick tunnel by default, the user's named tunnel
 * when configured, plus any `N4_PUBLIC_URL`. cloudflared reports a tunnel long before Cloudflare
 * answers for it, so its URL is published once a probe came back through it, or unconfirmed late.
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
  const reach = yield* Ref.make<{ readonly url: string | null; readonly status: N4PublicReach }>({
    url: null,
    status: enabled ? "connecting" : "ready",
  });
  const publish = Effect.gen(function* () {
    const { url, status } = yield* Ref.get(reach);
    const urls = url === null || isReachPending(status) ? fixed : [url, ...fixed];
    // Addresses the user set are taken to work, so codes don't wait for the tunnel beside them.
    yield* control.setPublicUrls(urls, fixed.length > 0 ? "ready" : status);
  });
  yield* publish;

  if (named && Option.isNone(config.hostname)) {
    yield* Effect.logWarning("N4_TUNNEL_TOKEN needs N4_TUNNEL_HOSTNAME; the tunnel is off");
    return;
  }
  if (!enabled) return;

  const probe = yield* N4TunnelProbe;
  const connected = yield* N4TunnelConnected;
  const online = yield* N4TunnelOnline;
  // New codes wait for the tunnel only this long, however often cloudflared restarts meanwhile.
  const readyWindow = yield* FiberHandle.make();
  const openReadyWindow = Effect.gen(function* () {
    yield* Ref.update(reach, (current) => ({
      ...current,
      status: current.url === null ? ("connecting" as const) : ("confirming" as const),
    }));
    yield* publish;
    yield* FiberHandle.run(
      readyWindow,
      Effect.gen(function* () {
        yield* Effect.sleep(TUNNEL_READY_WINDOW);
        const { url } = yield* Ref.updateAndGet(reach, (current) => ({
          ...current,
          status: "unconfirmed" as const,
        }));
        yield* Effect.logWarning("N4 tunnel not confirmed reachable", { url });
        yield* publish;
      }),
    );
  });

  const cloudflared = yield* N4Cloudflared;
  yield* openReadyWindow;
  const executable = yield* cloudflared.executable(
    Ref.update(reach, (current) => ({
      ...current,
      status: isReachPending(current.status) ? ("installing" as const) : current.status,
    })).pipe(Effect.andThen(publish)),
  );
  if (Option.isNone(executable)) {
    yield* FiberHandle.clear(readyWindow);
    yield* Ref.set(reach, { url: null, status: "ready" });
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
    // Quick tunnels default to QUIC and never fall back when UDP is blocked (common behind VPNs
    // and corporate networks), leaving a tunnel that never registers. HTTP/2 runs over TCP and
    // keeps post-quantum key agreement, so use it unless the user picked a protocol.
    ...(executable.value.env.TUNNEL_TRANSPORT_PROTOCOL?.trim()
      ? {}
      : { TUNNEL_TRANSPORT_PROTOCOL: "http2" }),
    ...(Option.isSome(config.token) ? { TUNNEL_TOKEN: Redacted.value(config.token.value) } : {}),
  };
  const args = named
    ? ["tunnel", "--no-autoupdate", "run"]
    : ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${gatewayPort}`];
  const namedUrl = Option.map(config.hostname, gatewayUrlForHost);

  const connectHost = named ? undefined : QUICK_TUNNEL_EDGE;
  const confirm = Effect.fn("N4Tunnel.confirm")(function* (
    url: string,
    metricsAddress: Ref.Ref<string | undefined>,
    stalled: Deferred.Deferred<void>,
  ) {
    let disconnected = 0;
    while (!(yield* probe(url, connectHost))) {
      const { status } = yield* Ref.get(reach);
      if (isReachPending(status)) {
        yield* Effect.sleep(PROBE_INTERVAL);
        continue;
      }
      // A named tunnel keeps its hostname, so cloudflared's own reconnecting is enough.
      const address = named ? undefined : yield* Ref.get(metricsAddress);
      disconnected =
        address === undefined || (yield* connected(address)) || !(yield* online)
          ? 0
          : disconnected + 1;
      if (disconnected >= STALLED_AFTER_FAILURES) {
        yield* Effect.logWarning("N4 tunnel never connected; restarting cloudflared", { url });
        yield* Deferred.succeed(stalled, undefined);
        return;
      }
      yield* Effect.sleep(LATE_PROBE_INTERVAL);
    }
    yield* FiberHandle.clear(readyWindow);
    yield* Ref.set(reach, { url, status: "ready" });
    yield* publish;
    let failures = 0;
    while (failures < STALLED_AFTER_FAILURES) {
      yield* Effect.sleep(LATE_PROBE_INTERVAL);
      failures = (yield* probe(url, connectHost)) || !(yield* online) ? 0 : failures + 1;
    }
    yield* Effect.logWarning("N4 tunnel stopped answering; restarting cloudflared", { url });
    yield* Deferred.succeed(stalled, undefined);
  });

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
      // Scoped to this process, so its probe ends with it; a new URL replaces the old one's.
      const confirming = yield* FiberHandle.make();
      const stalled = yield* Deferred.make<void>();
      const metricsAddress = yield* Ref.make<string | undefined>(undefined);
      const announced = Effect.fn("N4Tunnel.announced")(function* (url: string) {
        const previous = yield* Ref.getAndUpdate(reach, (current) => ({
          url,
          status: isReachPending(current.status) ? ("confirming" as const) : current.status,
        }));
        if (previous.url === url) return;
        yield* previous.status === "ready" ? openReadyWindow : publish;
        yield* FiberHandle.run(confirming, confirm(url, metricsAddress, stalled));
      });
      const exited = child.all.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const metrics = METRICS_ADDRESS.exec(line)?.[1];
          if (metrics !== undefined) return Ref.set(metricsAddress, metrics);
          const quick = named ? undefined : QUICK_TUNNEL_URL.exec(line)?.[0];
          if (quick !== undefined) return announced(gatewayUrlForHost(quick));
          if (named && REGISTERED.test(line) && Option.isSome(namedUrl)) {
            return announced(namedUrl.value);
          }
          return Effect.void;
        }),
        Effect.andThen(child.exitCode),
      );
      // Closing the scope stops a stalled cloudflared.
      return yield* Effect.raceFirst(
        exited,
        Deferred.await(stalled).pipe(Effect.as("stalled" as const)),
      );
    }),
  );

  yield* openReadyWindow;
  const restartDelay = yield* Ref.make(0);
  return yield* Effect.forever(
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const exit = yield* Effect.result(runOnce);
      const before = yield* Ref.getAndUpdate(reach, (current) => ({
        url: null,
        status: isReachPending(current.status) ? ("connecting" as const) : current.status,
      }));
      yield* before.status === "ready" ? openReadyWindow : publish;
      const uptimeMillis = (yield* Clock.currentTimeMillis) - started;
      // A stalled connector wasn't healthy however long it ran, so stalls keep backing off.
      const healthy =
        uptimeMillis >= Duration.toMillis(STABLE_UPTIME) &&
        !(exit._tag === "Success" && exit.success === "stalled");
      const delay = yield* Ref.updateAndGet(restartDelay, (current) =>
        healthy ? 0 : Math.min(Math.max(current * 2, 1000), Duration.toMillis(MAX_RESTART_DELAY)),
      );
      yield* Effect.logWarning("N4 tunnel exited; restarting", { exit, uptimeMillis, delay });
      yield* Effect.sleep(Duration.millis(delay));
    }),
  );
});
