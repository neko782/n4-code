import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  N4HttpApi,
  N4DeviceName,
  type N4DevicesSnapshot,
  type N4PairingCode,
  type N4PairingRequest,
  type N4PublicReach,
} from "@t3tools/n4-gateway/api";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Terminal from "effect/Terminal";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { renderTerminalQrCode } from "../startupAccess.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";

export class N4ServerNotRunningError extends Schema.TaggedError<N4ServerNotRunningError>()(
  "N4ServerNotRunningError",
  { statePath: Schema.String },
) {
  override get message(): string {
    return `No running N4 Code server found (checked ${this.statePath}). Device control goes through the running server; start it first.`;
  }
}

export class N4PairingFailedError extends Schema.TaggedError<N4PairingFailedError>()(
  "N4PairingFailedError",
  {},
) {
  override get message(): string {
    return "Pairing failed: the device did not confirm it saved its keys, so nothing was stored.";
  }
}

type N4Client = HttpApiClient.ForApi<typeof N4HttpApi>;

const SESSION_TTL = Duration.minutes(2);
/** Outlives a pairing code and its approval, so `pair` can wait for the device. */
const PAIR_SESSION_TTL = Duration.minutes(15);

/** Runs against the live server as a short-lived session, so its gateway applies the change. */
const withServer = Effect.fn("n4.cli.withServer")(function* <A, E, R>(
  flags: CliAuthLocationFlags & { readonly json?: boolean },
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  run: (client: N4Client) => Effect.Effect<A, E, R>,
  ttl: Duration.Duration = SESSION_TTL,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  return yield* Effect.gen(function* () {
    const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(running)) {
      return yield* new N4ServerNotRunningError({ statePath: config.serverRuntimeStatePath });
    }
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* Effect.acquireRelease(
      auth.issueSession({ scopes, subject: "cli", label: "n4 cli", ttl }),
      ({ sessionId }) => auth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
    );
    const client = yield* HttpApiClient.make(N4HttpApi, {
      baseUrl: running.value.origin,
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(session.token)),
    }).pipe(Effect.provide(FetchHttpClient.layer));
    return yield* run(client);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function formatSnapshot(snapshot: N4DevicesSnapshot): string {
  const lines = [
    snapshot.remotePaused
      ? "Remote access: paused"
      : snapshot.gatewayPort === null
        ? snapshot.gatewayUnavailable?.reason === "portInUse"
          ? `Remote access: unavailable, port ${snapshot.gatewayUnavailable.port} is already in use`
          : "Remote access: gateway not running"
        : `Remote access: on (gateway port ${snapshot.gatewayPort})`,
  ];
  if (!snapshot.remotePaused && snapshot.publicUrls.length > 0) {
    lines.push(`Reachable at: ${snapshot.publicUrls.join(", ")}`);
  }
  if (snapshot.devices.length === 0) lines.push("No paired devices.");
  for (const device of snapshot.devices) {
    const seen = device.online ? "online" : `last seen ${device.lastSeenAt ?? "never"}`;
    lines.push(`${device.id}  ${device.name}  [${device.fingerprint}]  ${seen}`);
  }
  return `${lines.join("\n")}\n`;
}

const printSnapshot = (json: boolean) => (snapshot: N4DevicesSnapshot) =>
  json
    ? encodeSnapshot(snapshot).pipe(Effect.orDie, Effect.flatMap(Console.log))
    : Console.log(formatSnapshot(snapshot));

const NEARBY_ONLY_NOTE =
  "This server isn't reachable from other networks yet, so only a device on this network finds it. Elsewhere, enter this server's address on the device.\n";

const REACH_STEP: Partial<Record<N4PublicReach, string>> = {
  installing: "Downloading the tunnel program. This only happens once.",
  connecting: "Opening a tunnel so devices can connect from anywhere.",
  confirming: "Waiting for Cloudflare to switch the tunnel on. This can take a minute or two.",
};

/** Prints what the server is waiting for, until interrupted. */
const reportReach = Effect.fn("n4.cli.reportReach")(
  function* (client: N4Client) {
    let current = yield* client.n4.pairingRequests({ headers: {}, query: {} });
    let printed: string | undefined;
    while (true) {
      const step = current.reach && REACH_STEP[current.reach];
      if (step !== undefined && step !== printed) yield* Console.log(step);
      printed = step;
      current = yield* client.n4.pairingRequests({
        headers: {},
        query: { since: current.version },
      });
    }
  },
  Effect.catch(() => Effect.never),
);

/** Waits for a device to present `issued`, or none once the code expires unused. */
const awaitPairingRequest = Effect.fn("n4.cli.awaitPairingRequest")(function* (
  client: N4Client,
  issued: N4PairingCode,
) {
  const expiresAt = Date.parse(issued.expiresAt);
  let since: number | undefined;
  while (true) {
    const current = yield* client.n4.pairingRequests({
      headers: {},
      query: since === undefined ? {} : { since },
    });
    const request = current.requests.find((pending) => pending.codeId === issued.codeId);
    if (request) return Option.some(request);
    if ((yield* Clock.currentTimeMillis) >= expiresAt) return Option.none<N4PairingRequest>();
    since = current.version;
  }
});

/** How the pairing ended, or `gone` when the request was no longer waiting. */
const answerPairing = (client: N4Client, id: string, allow: boolean) =>
  client.n4.answerPairingRequest({ headers: {}, payload: { id, allow } }).pipe(
    Effect.map((answer) => answer.outcome),
    Effect.catchTags({ EnvironmentHttpBadRequestError: () => Effect.succeed("gone" as const) }),
  );

/** Asks the owner at this terminal, answering no once the server would give up on its own. */
const confirmPairing = Effect.fn("n4.cli.confirmPairing")(function* (
  client: N4Client,
  request: N4PairingRequest,
) {
  const terminal = yield* Terminal.Terminal;
  // The code goes first, on its own line, so nothing in the device's name can sit beside it.
  yield* terminal.display(
    `Code: ${request.code}\nAllow the device named "${request.deviceName}" to pair? Answer y only if it shows the same code. [y/N] `,
  );
  const waitMs = Math.max(0, Date.parse(request.expiresAt) - (yield* Clock.currentTimeMillis));
  const line = yield* terminal.readLine.pipe(
    Effect.timeoutOption(Duration.millis(waitMs)),
    Effect.catchTags({ QuitError: () => Effect.succeedNone }),
  );
  const allow = Option.exists(line, (answer) => /^\s*y(es)?\s*$/i.test(answer));
  if (Option.isNone(line)) yield* Console.log("");
  return yield* answerPairing(client, request.id, allow);
});

const PAIR_OUTCOME = {
  paired: "Paired. The device can now use this server.",
  declined: "Pairing declined. The code is spent; run n4 pair again for a new one.",
  failed:
    "Pairing failed: the device did not confirm it saved its keys, so nothing was stored. Run n4 pair again for a new code.",
  gone: "The device stopped waiting (it disconnected or timed out). Run n4 pair again for a new code.",
} as const;

/** N4 listens on loopback only, so this takes the place of upstream's `pair` links. */
export const n4PairCommand = Command.make("pair", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("Show a one-time code (and QR) that pairs a new device."),
  Command.withHandler((flags) =>
    // The paired device gets this session's scopes, so ask for the standard client's.
    withServer(
      flags,
      AuthStandardClientScopes,
      (client) =>
        Effect.gen(function* () {
          if (!flags.json) yield* Console.log("Getting ready…");
          const create = client.n4.createPairingCode({ headers: {} });
          const issued = yield* flags.json
            ? create
            : create.pipe(Effect.raceFirst(reportReach(client)));
          if (flags.json) {
            return yield* encodeSnapshot(issued).pipe(Effect.orDie, Effect.flatMap(Console.log));
          }
          yield* Console.log(
            `${renderTerminalQrCode(issued.code)}\n${issued.code}\n\nScan or paste this code in N4 Code on the new device. It works once and expires at ${issued.expiresAt}.\n`,
          );
          if (issued.nearbyOnly) yield* Console.log(NEARBY_ONLY_NOTE);
          yield* Console.log("Waiting for the device… (Ctrl+C to stop)");
          const request = yield* awaitPairingRequest(client, issued);
          if (Option.isNone(request)) {
            return yield* Console.log("The code expired unused. Run n4 pair again.");
          }
          yield* Console.log(PAIR_OUTCOME[yield* confirmPairing(client, request.value)]);
        }),
      PAIR_SESSION_TTL,
    ),
  ),
);

const pairingRequestIdArgument = Argument.String("id").pipe(
  Argument.withDescription("Pairing request id, from n4 pairing list."),
);

const pairingListCommand = Command.make("list", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("List devices waiting to be allowed to pair."),
  Command.withHandler((flags) =>
    withServer(flags, [AuthAccessWriteScope], (client) =>
      Effect.gen(function* () {
        const current = yield* client.n4.pairingRequests({ headers: {}, query: {} });
        if (flags.json) {
          return yield* encodeSnapshot(current.requests).pipe(
            Effect.orDie,
            Effect.flatMap(Console.log),
          );
        }
        if (current.requests.length === 0) return yield* Console.log("No devices are waiting.");
        for (const request of current.requests) {
          yield* Console.log(
            `${request.id}  code ${request.code}  until ${request.expiresAt}  ${request.deviceName}`,
          );
        }
      }),
    ),
  ),
);

const pairingAnswerCommand = (allow: boolean) =>
  Command.make(allow ? "allow" : "deny", {
    ...authLocationFlags,
    id: pairingRequestIdArgument,
  }).pipe(
    Command.withDescription(
      allow
        ? "Let a waiting device pair. Check first that it shows the same code."
        : "Refuse a waiting device. Its code is spent.",
    ),
    Command.withHandler((flags) =>
      withServer(flags, [AuthAccessWriteScope], (client) =>
        client.n4
          .answerPairingRequest({ headers: {}, payload: { id: flags.id, allow } })
          .pipe(
            Effect.flatMap((answer) =>
              answer.outcome === "failed"
                ? Effect.fail(new N4PairingFailedError())
                : Console.log(
                    answer.outcome === "paired" ? PAIR_OUTCOME.paired : "Pairing declined.",
                  ),
            ),
          ),
      ),
    ),
  );

const deviceIdArgument = Argument.String("id").pipe(Argument.withDescription("Device id."));

const devicesListCommand = Command.make("list", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("List paired devices."),
  Command.withHandler((flags) =>
    withServer(flags, [AuthAccessReadScope], (client) =>
      client.n4.devices({ headers: {} }).pipe(Effect.flatMap(printSnapshot(flags.json))),
    ),
  ),
);

const devicesRenameCommand = Command.make("rename", {
  ...authLocationFlags,
  id: deviceIdArgument,
  name: Argument.String("name").pipe(
    Argument.withDescription("New device name."),
    Argument.withSchema(N4DeviceName),
  ),
}).pipe(
  Command.withDescription("Rename a paired device."),
  Command.withHandler((flags) =>
    withServer(flags, [AuthAccessWriteScope], (client) =>
      client.n4
        .renameDevice({ headers: {}, payload: { id: flags.id, name: flags.name } })
        .pipe(Effect.flatMap(printSnapshot(false))),
    ),
  ),
);

const devicesRevokeCommand = Command.make("revoke", {
  ...authLocationFlags,
  id: deviceIdArgument,
}).pipe(
  Command.withDescription("Unpair a device and end its sessions now."),
  Command.withHandler((flags) =>
    withServer(flags, [AuthAccessWriteScope], (client) =>
      client.n4
        .revokeDevice({ headers: {}, payload: { id: flags.id } })
        .pipe(Effect.flatMap(printSnapshot(false))),
    ),
  ),
);

const remoteCommand = (paused: boolean) =>
  Command.make(paused ? "pause" : "resume", { ...authLocationFlags }).pipe(
    Command.withDescription(
      paused
        ? "Turn off remote access and end every device session. Devices stay paired."
        : "Turn remote access back on.",
    ),
    Command.withHandler((flags) =>
      withServer(flags, [AuthAccessWriteScope], (client) =>
        client.n4
          .setRemotePaused({ headers: {}, payload: { paused } })
          .pipe(Effect.flatMap(printSnapshot(false))),
      ),
    ),
  );

export const n4Commands = [
  Command.make("pairing").pipe(
    Command.withDescription("List, allow and deny devices waiting to pair."),
    Command.withSubcommands([
      pairingListCommand,
      pairingAnswerCommand(true),
      pairingAnswerCommand(false),
    ]),
  ),
  Command.make("devices").pipe(
    Command.withDescription("List, rename and revoke paired devices."),
    Command.withSubcommands([devicesListCommand, devicesRenameCommand, devicesRevokeCommand]),
  ),
  Command.make("remote").pipe(
    Command.withDescription("Pause or resume remote access."),
    Command.withSubcommands([remoteCommand(true), remoteCommand(false)]),
  ),
];
