import {
  EnvironmentAuthenticatedAuth,
  EnvironmentHttpBadRequestError,
  EnvironmentInternalError,
  EnvironmentScopeRequiredError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

export const N4DeviceSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  fingerprint: Schema.String,
  pairedAt: Schema.String,
  lastSeenAt: Schema.NullOr(Schema.String),
  online: Schema.Boolean,
});
export type N4DeviceSummary = typeof N4DeviceSummary.Type;

export const N4DevicesSnapshot = Schema.Struct({
  remotePaused: Schema.Boolean,
  /** Null while the gateway is not listening, so no device can reach this server. */
  gatewayPort: Schema.NullOr(Schema.Number),
  /** Public gateway URLs, such as the tunnel's; empty when only the LAN can reach it. */
  publicUrls: Schema.Array(Schema.String),
  /** Why the gateway is not listening, when it tried and failed. Older servers omit it. */
  gatewayUnavailable: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ reason: Schema.Literals(["portInUse", "failed"]), port: Schema.Number }),
    ),
  ),
  devices: Schema.Array(N4DeviceSummary),
});
export type N4DevicesSnapshot = typeof N4DevicesSnapshot.Type;
export type N4GatewayUnavailable = NonNullable<N4DevicesSnapshot["gatewayUnavailable"]>;

export const N4DeviceName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const N4RenameDeviceInput = Schema.Struct({ id: Schema.String, name: N4DeviceName });
export const N4RevokeDeviceInput = Schema.Struct({ id: Schema.String });
export const N4SetRemotePausedInput = Schema.Struct({ paused: Schema.Boolean });

export const N4PairingCode = Schema.Struct({
  code: Schema.String,
  expiresAt: Schema.String,
  /** The code could not be published for devices elsewhere: they need the LAN or an address. */
  nearbyOnly: Schema.Boolean,
});
export type N4PairingCode = typeof N4PairingCode.Type;

const Headers = Schema.Struct({ authorization: Schema.optionalKey(Schema.String) });
const ReadErrors = [EnvironmentScopeRequiredError, EnvironmentInternalError] as const;
const WriteErrors = [
  EnvironmentHttpBadRequestError,
  EnvironmentScopeRequiredError,
  EnvironmentInternalError,
] as const;

export class N4DevicesHttpApi extends HttpApiGroup.make("n4")
  .add(
    HttpApiEndpoint.get("devices", "/api/n4/devices", {
      headers: Headers,
      success: N4DevicesSnapshot,
      error: ReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("renameDevice", "/api/n4/devices/rename", {
      headers: Headers,
      payload: N4RenameDeviceInput,
      success: N4DevicesSnapshot,
      error: WriteErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("revokeDevice", "/api/n4/devices/revoke", {
      headers: Headers,
      payload: N4RevokeDeviceInput,
      success: N4DevicesSnapshot,
      error: WriteErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("setRemotePaused", "/api/n4/remote", {
      headers: Headers,
      payload: N4SetRemotePausedInput,
      success: N4DevicesSnapshot,
      error: WriteErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("createPairingCode", "/api/n4/pairing", {
      headers: Headers,
      success: N4PairingCode,
      error: WriteErrors,
    }),
  )
  .middleware(EnvironmentAuthenticatedAuth) {}

export class N4HttpApi extends HttpApi.make("n4").add(N4DevicesHttpApi) {}
