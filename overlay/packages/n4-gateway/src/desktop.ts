import * as Schema from "effect/Schema";

/** What the desktop renderer asks the main process for when the user adds an N4 server. */
export const N4PairServerInput = Schema.Struct({
  code: Schema.String,
  /** Where the server is; empty means look it up on the LAN. */
  address: Schema.optionalKey(Schema.String),
  /** Names this pairing in the confirmation-code messages the main process sends back. */
  requestId: Schema.optionalKey(Schema.String),
});

/** Main → renderer while pairing: the code to confirm on the server. */
export interface N4PairingCodeMessage {
  readonly requestId: string;
  readonly code: string;
}
export type N4PairServerInput = typeof N4PairServerInput.Type;

export const N4PairServerResult = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("paired"),
    /** The loopback proxy the app saves as this environment's address. */
    httpBaseUrl: Schema.String,
    /** One-time upstream credential, redeemed through the proxy. */
    credential: Schema.String,
    serverName: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    reason: Schema.Literals([
      "invalid-code",
      "not-found",
      "bad-address",
      "rejected",
      "unreachable",
      "unexpected",
      "no-secure-storage",
      "declined",
      "timeout",
    ]),
  }),
]);
export type N4PairServerResult = typeof N4PairServerResult.Type;

/** Names a saved server by its loopback proxy address. */
export const N4ForgetServerInput = Schema.Struct({ httpBaseUrl: Schema.String });

/**
 * A saved server's loopback proxy left its saved port because another program holds it. Both are
 * loopback origins; the renderer repoints the environment from `from` to `to`.
 */
export const N4ProxyMove = Schema.Struct({ from: Schema.String, to: Schema.String });
export type N4ProxyMove = typeof N4ProxyMove.Type;

export interface N4DesktopBridge {
  /**
   * Pairs with a server and starts its loopback proxy. `onConfirmationCode` gets the code to
   * confirm on the server while its owner decides.
   */
  readonly pairServer: (
    input: Omit<N4PairServerInput, "requestId">,
    onConfirmationCode?: (code: string) => void,
  ) => Promise<N4PairServerResult>;
  /** This desktop's device fingerprint on the server behind a saved proxy, as that server lists it. */
  readonly identityFingerprint: (httpBaseUrl: string) => Promise<string | null>;
  /** Stops the proxy behind a saved environment and drops its keys. */
  readonly forgetServer: (httpBaseUrl: string) => Promise<void>;
  /** Saved addresses whose proxy had to move; the main process blocks the old ones meanwhile. */
  readonly proxyMoves: () => Promise<ReadonlyArray<N4ProxyMove>>;
  /** Tells the main process these moves' environments now use the new address. */
  readonly settleProxyMoves: (moves: ReadonlyArray<N4ProxyMove>) => Promise<void>;
}

declare module "@t3tools/contracts/ipc" {
  interface DesktopBridge {
    readonly n4?: N4DesktopBridge;
  }
}
