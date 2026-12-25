import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { N4PairingRequests, N4PublicReach } from "@t3tools/n4-gateway/api";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, Var } from "gt-react";
import { CopyIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { QRCodeSvg } from "~/components/ui/qr-code";
import { Spinner } from "~/components/ui/spinner";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowSecond } from "~/hooks/useNowSecond";
import { useEnvironmentQuery } from "~/state/query";

import { n4Environment } from "./state";

const noRequests: Atom.Atom<AsyncResult.AsyncResult<N4PairingRequests, unknown>> = Atom.make(
  AsyncResult.initial(),
);

function formatCountdown(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * Shows a one-time pairing code as a QR code with its countdown. The code is minted when the
 * dialog opens and never stored; closing the dialog drops it.
 */
export function PairDeviceDialog({
  environmentId,
  open,
  onOpenChange,
  pairedDeviceName,
}: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Set once a device paired while the dialog was open. */
  readonly pairedDeviceName: string | null;
}) {
  // While a device waits for the owner's answer, the app-wide prompt asks instead of this dialog.
  const requests = useAtomValue(
    open ? n4Environment.pairingRequests({ environmentId, input: null }) : noRequests,
  );
  const current = AsyncResult.getOrElse(requests, () => null);
  const approving = (current?.requests.length ?? 0) > 0;
  return (
    <Dialog open={open && !approving} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            <T>Pair a device</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              In N4 Code on the new device, choose Add server and scan this code or paste it. The
              code works once.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {open ? (
            <PairingCodePanel
              environmentId={environmentId}
              pairedDeviceName={pairedDeviceName}
              reach={current?.reach}
            />
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** What the server is doing while it holds the new code back. */
function reachText(gt: ReturnType<typeof useGT>, reach: N4PublicReach): string {
  switch (reach) {
    case "installing":
      return gt`Downloading the tunnel program. This only happens once.`;
    case "connecting":
      return gt`Opening a tunnel so devices can connect from anywhere.`;
    case "confirming":
      return gt`Waiting for Cloudflare to switch the tunnel on. This can take a minute or two.`;
    case "unconfirmed":
    case "ready":
      return gt`Publishing the code so your device can find it.`;
  }
}

function PairingCodePanel({
  environmentId,
  pairedDeviceName,
  reach,
}: {
  readonly environmentId: EnvironmentId;
  readonly pairedDeviceName: string | null;
  readonly reach: N4PublicReach | undefined;
}) {
  const gt = useGT();
  const nowMs = useNowSecond();
  const [attempt, setAttempt] = useState(0);
  const query = useEnvironmentQuery(
    n4Environment.pairingCode({ environmentId, input: { attempt } }),
  );
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const code = query.data;
  const remainingMs = code ? new Date(code.expiresAt).getTime() - nowMs : 0;

  if (pairedDeviceName !== null) {
    return (
      <p className="rounded-lg border border-success/40 bg-success/8 px-3 py-4 text-center text-sm">
        <T>
          Paired{" "}
          <Var>
            <span className="font-medium">{pairedDeviceName}</span>
          </Var>
          .
        </T>
      </p>
    );
  }
  if (query.error !== null) {
    return <p className="text-sm text-destructive-foreground">{query.error}</p>;
  }
  if (code === null) {
    return (
      <div className="flex h-56 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <Spinner />
        <T>Getting ready…</T>
        <span className="min-h-8 text-center text-xs" aria-live="polite">
          {reach === undefined ? null : reachText(gt, reach)}
        </span>
      </div>
    );
  }
  if (remainingMs <= 0) {
    return (
      <div className="flex h-56 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <T>This code expired.</T>
        <Button size="sm" variant="outline" onClick={() => setAttempt((value) => value + 1)}>
          <T>New code</T>
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-3">
      <div className="rounded-xl border border-border/60 bg-white p-3">
        <QRCodeSvg
          value={code.code}
          size={192}
          level="M"
          marginSize={1}
          title={gt`N4 pairing code`}
        />
      </div>
      <button
        type="button"
        className="flex max-w-full items-center gap-2 rounded-md px-2 py-1 font-mono text-2xs break-all text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={() => copyToClipboard(code.code, undefined)}
        aria-label={gt`Copy pairing code`}
      >
        <span className="min-w-0">{code.code}</span>
        <CopyIcon aria-hidden className="size-3 shrink-0" />
      </button>
      {code.nearbyOnly ? (
        <p className="text-center text-xs text-warning-foreground">
          <T>
            This computer isn't reachable from other networks yet, so only a device on this network
            finds it. Elsewhere, enter this computer's address on the device.
          </T>
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground tabular-nums">
        {isCopied ? (
          <T>Copied</T>
        ) : (
          <T>
            Expires in <Var>{formatCountdown(remainingMs)}</Var>
          </T>
        )}
      </p>
    </div>
  );
}
