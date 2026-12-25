import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { N4PairServerResult } from "@t3tools/n4-gateway/desktop";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { connectPairing as connectPairingAtom } from "~/connection/onboarding";
import { useAtomCommand } from "~/state/use-atom-command";

import { n4Bridge } from "./bridge";

type FailureReason = Extract<N4PairServerResult, { type: "failed" }>["reason"];

function failureText(gt: ReturnType<typeof useGT>, reason: FailureReason): string {
  switch (reason) {
    case "invalid-code":
      return gt`That is not an N4 pairing code. It starts with n4pair:.`;
    case "not-found":
      return window.desktopBridge
        ? gt`No server with this code answered on this network. Enter the server's address.`
        : gt`No server with this code was found. Check that its tunnel is on, then try again or enter its tunnel address.`;
    case "bad-address":
      return gt`That address doesn't look like a server address.`;
    case "rejected":
      return gt`The server didn't accept this code. It may have expired or been used already.`;
    case "unreachable":
      return gt`Couldn't reach the server. Check that it is running with remote access on, and the address if you entered one.`;
    case "unexpected":
      return gt`Something went wrong while pairing. Create a new code and try again.`;
    case "no-secure-storage":
      return gt`This system has no secure storage for the server's keys.`;
    case "declined":
      return gt`Pairing was declined on the server.`;
    case "timeout":
      return gt`Pairing timed out because nobody answered on the server. Create a new code and try again.`;
  }
}

/** Pairs this desktop or browser with an N4 server and saves it as an environment. */
export function AddN4ServerFields(props: {
  readonly expectedEnvironmentId?: EnvironmentId | undefined;
  readonly addLabel: string;
  readonly onPaired: (serverName: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const bridge = n4Bridge();
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const [code, setCode] = useState("");
  const [address, setAddress] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmationCode, setConfirmationCode] = useState<string | null>(null);

  if (bridge === undefined) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>Add N4 servers from the desktop or mobile app.</T>
      </p>
    );
  }

  /** Resolves with an error to show, or null once the environment is saved. */
  const pairAndConnect = async (): Promise<string | null> => {
    const paired = await bridge.pairServer(
      {
        code: code.trim(),
        ...(address.trim() === "" ? {} : { address: address.trim() }),
      },
      setConfirmationCode,
    );
    setConfirmationCode(null);
    if (paired.type === "failed") return failureText(gt, paired.reason);
    const result = await connectPairing({
      host: paired.httpBaseUrl,
      pairingCode: paired.credential,
      ...(props.expectedEnvironmentId
        ? { expectedEnvironmentId: props.expectedEnvironmentId }
        : {}),
    });
    if (result._tag === "Success") {
      props.onPaired(paired.serverName);
      return null;
    }
    await bridge.forgetServer(paired.httpBaseUrl);
    if (isAtomCommandInterrupted(result)) return null;
    const failure = squashAtomCommandFailure(result);
    return failure instanceof Error
      ? (thrownErrorMessage(failure, m) ?? failure.message)
      : gt`Failed to add backend.`;
  };

  const submit = async () => {
    setPending(true);
    setError(null);
    const failure = await pairAndConnect().catch((cause: unknown) => {
      console.error("[n4] adding the paired server failed", cause);
      return failureText(gt, "unexpected");
    });
    setPending(false);
    setConfirmationCode(null);
    setError(failure);
  };

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Pairing code</T>
          </span>
          <Input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="n4pair:…"
            disabled={pending}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Address</T>
          </span>
          <Input
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder={
              window.desktopBridge
                ? gt`Found automatically on this network`
                : gt`Found automatically`
            }
            disabled={pending}
            spellCheck={false}
          />
          <span className="mt-1 block text-2xs text-muted-foreground">
            <T>
              Create a code on the server in Settings → Sharing & access or with the n4 pair
              command. Enter its address, such as a tunnel URL, only when it's on another network.
            </T>
          </span>
        </label>
      </div>
      {pending && confirmationCode ? (
        <Alert variant="info">
          <AlertDescription>
            <T>
              Confirm this code on the other computer:{" "}
              <Var>
                <span className="font-mono text-sm font-semibold tabular-nums">
                  {confirmationCode}
                </span>
              </Var>
            </T>
          </AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <Button
        variant="outline"
        className="w-full"
        disabled={pending || code.trim() === ""}
        onClick={() => void submit()}
      >
        <PlusIcon className="size-3.5" />
        {pending ? gt`Pairing…` : props.addLabel}
      </Button>
    </div>
  );
}
