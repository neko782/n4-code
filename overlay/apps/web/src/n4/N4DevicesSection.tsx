import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { isN4Build } from "@t3tools/n4-build";
import type { N4DeviceSummary } from "@t3tools/n4-gateway/api";
import { T, useGT, useMessages, Var } from "gt-react";
import { EllipsisIcon, PencilIcon, QrCodeIcon, SmartphoneIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { ConnectionStatusDot } from "~/components/ConnectionStatusDot";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "~/components/settings/itemRows";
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
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Switch } from "~/components/ui/switch";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { useNowSecond } from "~/hooks/useNowSecond";
import { m as resolveMessage } from "~/i18n/messages";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { PairDeviceDialog } from "./PairDeviceDialog";
import { n4Environment } from "./state";
import { openPairDeviceDialog, usePairDeviceDialogTarget } from "./pairDialogStore";

function useReportFailure() {
  const gt = useGT();
  return (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description:
          failure instanceof Error
            ? (thrownErrorMessage(failure, resolveMessage) ?? failure.message)
            : gt`Unknown error.`,
      }),
    );
  };
}

/** Devices paired with this server through the N4 gateway, and its remote access switch. */
export function N4DevicesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly canRead: boolean;
  readonly canWrite: boolean;
}) {
  return isN4Build() && props.canRead ? (
    <DevicesSection environmentId={props.environmentId} canWrite={props.canWrite} />
  ) : null;
}

function DevicesSection({
  environmentId,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(n4Environment.devices({ environmentId, input: null }));
  const setRemotePaused = useAtomCommand(n4Environment.setRemotePaused, { reportFailure: false });
  const reportFailure = useReportFailure();
  const pairTarget = usePairDeviceDialogTarget();
  const snapshot = query.data;
  const pairOpen = pairTarget?.environmentId === environmentId;
  const knownIds = pairOpen ? pairTarget.knownDeviceIds : null;
  const paired =
    knownIds !== null
      ? (snapshot?.devices.find((device) => !knownIds.has(device.id)) ?? null)
      : null;

  const setPairOpen = (open: boolean) => openPairDeviceDialog(open ? environmentId : null);

  const remoteDescription =
    snapshot === null
      ? gt`Loading…`
      : snapshot.remotePaused
        ? gt`Paused. No device can connect; paired devices stay paired.`
        : snapshot.gatewayPort === null
          ? snapshot.gatewayUnavailable?.reason === "portInUse"
            ? gt`Remote access is unavailable: port ${{ port: String(snapshot.gatewayUnavailable.port) }} is already in use by another program. Free it or set N4_GATEWAY_PORT, then restart N4 Code.`
            : snapshot.gatewayUnavailable
              ? gt`Remote access is unavailable: the gateway could not listen on port ${{ port: String(snapshot.gatewayUnavailable.port) }}. The server log has the reason.`
              : gt`The gateway is not running, so devices cannot reach this server.`
          : snapshot.publicUrls.length > 0
            ? gt`Paired devices connect through the encrypted gateway on port ${{ port: String(snapshot.gatewayPort) }}, or from anywhere at ${{ url: snapshot.publicUrls[0]! }}.`
            : gt`Paired devices connect through the encrypted gateway on port ${{ port: String(snapshot.gatewayPort) }}.`;

  return (
    <SettingsSection
      id="n4-devices"
      title={gt`Paired devices`}
      icon={<SmartphoneIcon aria-hidden className="size-4" />}
      headerAction={
        canWrite ? (
          <Button
            size="xs"
            variant="outline"
            disabled={snapshot === null || snapshot.remotePaused || snapshot.gatewayPort === null}
            onClick={() => setPairOpen(true)}
          >
            <QrCodeIcon aria-hidden />
            <T>Pair device</T>
          </Button>
        ) : undefined
      }
    >
      <SettingsRow
        title={gt`Remote access`}
        description={<span className="wrap-anywhere">{remoteDescription}</span>}
        control={
          <Switch
            checked={snapshot !== null && !snapshot.remotePaused}
            disabled={!canWrite || snapshot === null}
            aria-label={gt`Allow remote access`}
            onCheckedChange={async (enabled) => {
              if (!enabled) {
                const confirmed = await requestConfirmDialog(
                  gt`Pause remote access? Every connected device is disconnected now.`,
                  { variant: "destructive" },
                );
                if (confirmed === false) return;
              }
              reportFailure(
                gt`Could not change remote access`,
                await setRemotePaused({ environmentId, input: { paused: !enabled } }),
              );
            }}
          />
        }
      />
      {query.error !== null ? (
        <p className="px-4 py-3 text-xs text-destructive-foreground">{query.error}</p>
      ) : snapshot !== null && snapshot.devices.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          <T>No devices paired yet.</T>
        </p>
      ) : (
        snapshot?.devices.map((device) => (
          <DeviceRow
            key={device.id}
            environmentId={environmentId}
            device={device}
            canWrite={canWrite}
          />
        ))
      )}
      <PairDeviceDialog
        environmentId={environmentId}
        open={pairOpen}
        onOpenChange={setPairOpen}
        pairedDeviceName={paired?.name ?? null}
      />
    </SettingsSection>
  );
}

function DeviceRow({
  environmentId,
  device,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly device: N4DeviceSummary;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const revoke = useAtomCommand(n4Environment.revokeDevice, { reportFailure: false });
  const reportFailure = useReportFailure();
  const [renaming, setRenaming] = useState(false);

  const handleRevoke = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Unpair ${{ device: device.name }}? It is disconnected now and needs a new code to pair again.`,
      { variant: "destructive" },
    );
    if (confirmed === false) return;
    reportFailure(
      gt`Could not unpair the device`,
      await revoke({ environmentId, input: { id: device.id } }),
    );
  };

  const seen = device.online
    ? gt`Connected`
    : device.lastSeenAt
      ? gt`Last seen ${{ time: formatRelativeTimeLabel(device.lastSeenAt, nowMs, m) }}`
      : gt`Never connected`;

  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={seen}
              dotClassName={device.online ? "bg-success" : "bg-muted-foreground/40"}
            />
            <h3 className="truncate text-sm font-medium text-foreground">{device.name}</h3>
          </div>
          <p className="text-xs text-muted-foreground">
            <span className="font-mono">{device.fingerprint}</span>
            <span aria-hidden> · </span>
            {seen}
            <span aria-hidden> · </span>
            <T>
              Paired <Var>{formatRelativeTimeLabel(device.pairedAt, nowMs, m)}</Var>
            </T>
          </p>
        </div>
        {canWrite ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={gt`Actions for ${{ device: device.name }}`}
                />
              }
            >
              <EllipsisIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => setRenaming(true)}>
                <PencilIcon />
                <T>Rename…</T>
              </MenuItem>
              <MenuItem variant="destructive" onClick={() => void handleRevoke()}>
                <Trash2Icon />
                <T>Unpair</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
      <RenameDeviceDialog
        environmentId={environmentId}
        device={device}
        open={renaming}
        onOpenChange={setRenaming}
      />
    </div>
  );
}

function RenameDeviceDialog({
  environmentId,
  device,
  open,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly device: N4DeviceSummary;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const rename = useAtomCommand(n4Environment.renameDevice, { reportFailure: false });
  const reportFailure = useReportFailure();
  const [name, setName] = useState(device.name);
  const trimmed = name.trim();

  const submit = async () => {
    if (trimmed === "" || trimmed === device.name) return onOpenChange(false);
    const result = await rename({ environmentId, input: { id: device.id, name: trimmed } });
    reportFailure(gt`Could not rename the device`, result);
    if (result._tag === "Success") onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setName(device.name);
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-sm">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Rename device</T>
            </DialogTitle>
            <DialogDescription>
              <T>The name only shows on this server.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              autoFocus
              value={name}
              maxLength={64}
              aria-label={gt`Device name`}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={trimmed === ""}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
