import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { N4HttpApi, N4DeviceName, type N4DevicesSnapshot } from "@t3tools/n4-gateway/api";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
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

type N4Client = HttpApiClient.ForApi<typeof N4HttpApi>;

const SESSION_TTL = Duration.minutes(2);

/** Runs against the live server as a short-lived session, so its gateway applies the change. */
const withServer = Effect.fn("n4.cli.withServer")(function* <A, E, R>(
  flags: CliAuthLocationFlags & { readonly json?: boolean },
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  run: (client: N4Client) => Effect.Effect<A, E, R>,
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
      auth.issueSession({ scopes, subject: "cli", label: "n4 cli", ttl: SESSION_TTL }),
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

const pairCommand = Command.make("pair", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("Show a one-time code (and QR) that pairs a new device."),
  Command.withHandler((flags) =>
    // The paired device gets this session's scopes, so ask for what `t3 pair` grants.
    withServer(flags, AuthStandardClientScopes, (client) =>
      Effect.gen(function* () {
        if (!flags.json) yield* Console.log("Getting ready…");
        const issued = yield* client.n4.createPairingCode({ headers: {} });
        if (flags.json) {
          return yield* encodeSnapshot(issued).pipe(Effect.orDie, Effect.flatMap(Console.log));
        }
        yield* Console.log(
          `${renderTerminalQrCode(issued.code)}\n${issued.code}\n\nScan or paste this code in N4 Code on the new device. It works once and expires at ${issued.expiresAt}.\n`,
        );
        if (issued.nearbyOnly) yield* Console.log(NEARBY_ONLY_NOTE);
      }),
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

export const n4Command = Command.make("n4").pipe(
  Command.withDescription("Pair and control N4 devices."),
  Command.withSubcommands([
    pairCommand,
    Command.make("devices").pipe(
      Command.withDescription("List, rename and revoke paired devices."),
      Command.withSubcommands([devicesListCommand, devicesRenameCommand, devicesRevokeCommand]),
    ),
    Command.make("remote").pipe(
      Command.withDescription("Pause or resume remote access."),
      Command.withSubcommands([remoteCommand(true), remoteCommand(false)]),
    ),
  ]),
);
