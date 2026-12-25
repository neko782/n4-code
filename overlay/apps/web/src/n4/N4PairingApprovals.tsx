import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { N4PairingRequest } from "@t3tools/n4-gateway/api";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useMessages, Var } from "gt-react";
import { useState } from "react";

import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { useAtomCommand } from "~/state/use-atom-command";

import { openPairDeviceDialog, usePairDeviceDialogTarget } from "./pairDialogStore";
import { n4Environment } from "./state";

const requestsAtom = environmentAtomList("web-n4-pairing-requests", (environmentId) =>
  n4Environment.pairingRequests({ environmentId, input: null }),
);

interface Host {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** The environments with a device waiting for this owner's answer, in host order. */
function usePairingRequests(hosts: ReadonlyArray<Host>) {
  const lists = useAtomValue(
    requestsAtom(environmentIdsKey(hosts.map((host) => host.environmentId))),
  );
  return hosts.flatMap((host, index) =>
    (AsyncResult.getOrElse(lists[index]!, () => null)?.requests ?? []).map((request) => ({
      host,
      request,
    })),
  );
}

/**
 * Asks whoever manages an environment, on any screen, to allow a device that proved a pairing
 * code. The owner compares the code with the one the device shows; dismissing denies it.
 */
export function N4PairingApprovals({ hosts }: { readonly hosts: ReadonlyArray<Host> }) {
  const m = useMessages();
  const waiting = usePairingRequests(hosts);
  const answer = useAtomCommand(n4Environment.answerPairingRequest);
  const pairTarget = usePairDeviceDialogTarget();
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const current = waiting.find((entry) => !answered.has(entry.request.id)) ?? null;

  const respond = (
    entry: { readonly host: Host; readonly request: N4PairingRequest },
    allow: boolean,
  ) => {
    setAnswered((previous) => new Set(previous).add(entry.request.id));
    // The code that dialog showed is spent either way.
    if (pairTarget?.environmentId === entry.host.environmentId) openPairDeviceDialog(null);
    void answer({
      environmentId: entry.host.environmentId,
      input: { id: entry.request.id, allow },
    }).then((result) => {
      if (result._tag !== "Success" || result.value.outcome !== "failed") return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg`${{ device: entry.request.deviceName }} did not finish pairing`),
          description: m(
            msg`It disconnected before saving its keys, so nothing was stored. Create a new code to try again.`,
          ),
        }),
      );
    });
  };

  return (
    <AlertDialog
      open={current !== null}
      onOpenChange={(next) => {
        if (!next && current !== null) respond(current, false);
      }}
    >
      <AlertDialogPopup className="max-w-sm">
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Allow <Var>{current?.request.deviceName ?? ""}</Var> to pair?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              Allow it only if the device shows the same code. It can then use{" "}
              <Var>{current?.host.label ?? ""}</Var> from anywhere.
            </T>
          </AlertDialogDescription>
          <p className="py-2 text-center font-mono text-3xl tracking-widest tabular-nums">
            {current?.request.code}
          </p>
        </AlertDialogHeader>
        {/* New buttons for each request: a press begun on one request cannot answer the next. */}
        <AlertDialogFooter key={current?.request.id}>
          <Button variant="outline" onClick={() => current && respond(current, false)}>
            <T>Deny</T>
          </Button>
          <Button onClick={() => current && respond(current, true)}>
            <T>Allow</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
