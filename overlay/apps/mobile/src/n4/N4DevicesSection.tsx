import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { N4DeviceSummary, N4PublicReach } from "@t3tools/n4-gateway/api";
import { useAtomValue } from "@effect/atom-react";
import { QrCode } from "@t3tools/shared/qrCode";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Clipboard from "expo-clipboard";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import * as Dialog from "../components/ui/Dialog";
import { ListActionRow } from "../components/ui/ListActionRow";
import { ListRow } from "../components/ui/ListRow";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../features/settings/components/SettingsSwitchRow";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { n4RelativeTime } from "./relativeTime";
import { n4Environment } from "./state";

const QR_SIZE = 200;

function qrPath(value: string): { readonly path: string; readonly size: number } {
  const code = QrCode.encodeText(value, QrCode.Ecc.MEDIUM);
  const commands: string[] = [];
  for (let y = 0; y < code.size; y += 1) {
    let start = -1;
    for (let x = 0; x <= code.size; x += 1) {
      const dark = x < code.size && code.getModule(x, y);
      if (dark && start === -1) start = x;
      if (dark || start === -1) continue;
      commands.push(`M${start + 2} ${y + 2}h${x - start}v1H${start + 2}z`);
      start = -1;
    }
  }
  return { path: commands.join(""), size: code.size + 4 };
}

function useReportFailure() {
  const gt = useGT();
  const resolveMessage = useMessages();
  return (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      title,
      failure instanceof Error
        ? (thrownErrorMessage(failure, resolveMessage) ?? failure.message)
        : gt`Unknown error.`,
    );
  };
}

/** Devices paired with this server through the N4 gateway, and its remote access switch. */
export function N4DevicesSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const query = useEnvironmentQuery(
    canRead ? n4Environment.devices({ environmentId, input: null }) : null,
  );
  const setRemotePaused = useAtomCommand(n4Environment.setRemotePaused, { reportFailure: false });
  const reportFailure = useReportFailure();
  const [pairingAttempt, setPairingAttempt] = useState<number | null>(null);
  const snapshot = query.data;
  if (!canRead) return null;

  const changeRemote = async (enabled: boolean) => {
    reportFailure(
      gt`Could not change remote access`,
      await setRemotePaused({ environmentId, input: { paused: !enabled } }),
    );
  };

  return (
    <SettingsSection title={gt`Paired devices`}>
      <SettingsSwitchRow
        icon="wifi"
        label={gt`Remote access`}
        subtitle={
          snapshot === null
            ? gt`Loading…`
            : snapshot.remotePaused
              ? gt`Paused. No device can connect; paired devices stay paired.`
              : snapshot.gatewayUnavailable?.reason === "portInUse"
                ? gt`Remote access is unavailable: port ${{ port: String(snapshot.gatewayUnavailable.port) }} is already in use by another program. Free it or set N4_GATEWAY_PORT, then restart N4 Code.`
                : snapshot.gatewayUnavailable
                  ? gt`Remote access is unavailable: the gateway could not listen on port ${{ port: String(snapshot.gatewayUnavailable.port) }}. The server log has the reason.`
                  : gt`Paired devices connect through the encrypted gateway.`
        }
        disabled={!canWrite || snapshot === null}
        value={snapshot === null ? false : !snapshot.remotePaused}
        onValueChange={(enabled) => {
          if (enabled) return void changeRemote(true);
          Dialog.confirm({
            title: gt`Pause remote access?`,
            message: gt`Every connected device is disconnected now.`,
            confirmText: gt`Pause`,
            destructive: true,
            onConfirm: () => void changeRemote(false),
          });
        }}
      />
      {snapshot?.devices.map((device) => (
        <DeviceRow
          key={device.id}
          environmentId={environmentId}
          device={device}
          canWrite={canWrite}
        />
      ))}
      {query.error !== null ? (
        <Text className="px-4 py-3 text-sm text-danger-foreground">{query.error}</Text>
      ) : null}
      {canWrite && pairingAttempt !== null ? (
        <PairingCodeCard
          environmentId={environmentId}
          attempt={pairingAttempt}
          onRenew={() => setPairingAttempt(pairingAttempt + 1)}
          onDone={() => setPairingAttempt(null)}
        />
      ) : canWrite ? (
        <ListActionRow
          icon="qrcode.viewfinder"
          label={gt`Pair a device`}
          disabled={snapshot === null || snapshot.remotePaused || snapshot.gatewayPort === null}
          onPress={() => setPairingAttempt(Date.now())}
        />
      ) : null}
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
  const messages = useMessages();
  const rename = useAtomCommand(n4Environment.renameDevice, { reportFailure: false });
  const revoke = useAtomCommand(n4Environment.revokeDevice, { reportFailure: false });
  const reportFailure = useReportFailure();
  const seen = device.online
    ? gt`Connected`
    : device.lastSeenAt
      ? gt`Last seen ${{ time: n4RelativeTime(device.lastSeenAt, messages) }}`
      : gt`Never connected`;

  const openActions = () =>
    Dialog.alert(device.name, device.fingerprint, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt`Rename…`,
        onPress: () =>
          Dialog.prompt({
            title: gt`Rename device`,
            message: gt`The name only shows on this server.`,
            initialValue: device.name,
            confirmText: gt`Save`,
            onConfirm: (value) => {
              const name = value.trim().slice(0, 64);
              if (name === "" || name === device.name) return;
              void rename({ environmentId, input: { id: device.id, name } }).then((result) =>
                reportFailure(gt`Could not rename the device`, result),
              );
            },
          }),
      },
      {
        text: gt`Unpair`,
        style: "destructive",
        onPress: () =>
          Dialog.confirm({
            title: gt`Unpair ${{ device: device.name }}?`,
            message: gt`It is disconnected now and needs a new code to pair again.`,
            confirmText: gt`Unpair`,
            destructive: true,
            onConfirm: () =>
              void revoke({ environmentId, input: { id: device.id } }).then((result) =>
                reportFailure(gt`Could not unpair the device`, result),
              ),
          }),
      },
    ]);

  return (
    <ListRow
      icon={{ ios: "iphone", android: "smartphone" }}
      label={device.name}
      description={`${seen} · ${device.fingerprint}`}
      disabled={!canWrite}
      onPress={openActions}
    />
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

function PairingCodeCard({
  environmentId,
  attempt,
  onRenew,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly attempt: number;
  readonly onRenew: () => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    n4Environment.pairingCode({ environmentId, input: { attempt } }),
  );
  const issued = query.data;
  const requests = useAtomValue(n4Environment.pairingRequests({ environmentId, input: null }));
  const answer = useAtomCommand(n4Environment.answerPairingRequest, { reportFailure: false });
  const reportFailure = useReportFailure();
  const current = AsyncResult.getOrElse(requests, () => null);
  const request = current?.requests.find((pending) => pending.codeId === issued?.codeId);
  // Once a device presents this code it is spent, whatever happens to that request.
  const [spentCodeId, setSpentCodeId] = useState<string | null>(null);
  if (request && spentCodeId !== request.codeId) setSpentCodeId(request.codeId);
  const spent = !request && issued != null && spentCodeId === issued.codeId;
  const respond = (allow: boolean) => {
    if (!request) return;
    void answer({ environmentId, input: { id: request.id, allow } }).then((result) => {
      reportFailure(gt`Could not answer the pairing request`, result);
      // A device that didn't confirm leaves the card on its "code spent" note instead.
      if (result._tag === "Success" && result.value.outcome !== "failed") onDone();
    });
  };
  const qr = issued && !spent ? qrPath(issued.code) : null;

  if (request) {
    return (
      <View className="items-center gap-3 px-4 py-4">
        <Text className="text-center text-base font-t3-medium text-foreground">
          {gt`Allow ${{ device: request.deviceName }} to pair?`}
        </Text>
        <Text className="text-center text-sm text-foreground-muted">
          {gt`Check that the device shows this code:`}
        </Text>
        <Text selectable className="font-mono text-3xl font-t3-bold text-foreground">
          {request.code}
        </Text>
        <Text className="text-center text-sm text-foreground-muted">
          {gt`Allow only if the codes match. The device can then use this server from anywhere.`}
        </Text>
        <View className="w-full flex-row justify-center gap-2 pt-1">
          <Button tone="text" size="compact" label={gt`Deny`} onPress={() => respond(false)} />
          <Button tone="text" size="compact" label={gt`Allow`} onPress={() => respond(true)} />
        </View>
      </View>
    );
  }
  const expires = issued
    ? new Date(issued.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <View className="items-center gap-3 px-4 py-4">
      {qr ? (
        <View className="rounded-2xl bg-white p-2">
          <Svg width={QR_SIZE} height={QR_SIZE} viewBox={`0 0 ${qr.size} ${qr.size}`}>
            <Rect width={qr.size} height={qr.size} fill="#ffffff" />
            <Path d={qr.path} fill="#000000" />
          </Svg>
        </View>
      ) : spent ? null : (
        <Text className="text-center text-sm text-foreground-muted">
          {query.error ??
            [gt`Creating a code…`, ...(current?.reach ? [reachText(gt, current.reach)] : [])].join(
              "\n",
            )}
        </Text>
      )}
      {spent ? (
        <Text className="text-center text-sm text-foreground-muted">
          {gt`A device used this code but wasn't allowed in time, or it disconnected. Create a new code to try again.`}
        </Text>
      ) : issued ? (
        <>
          <Text selectable className="text-center font-mono text-xs text-foreground">
            {issued.code}
          </Text>
          <Text className="text-center text-sm text-foreground-muted">
            {gt`Scan or paste it in N4 Code on the new device. It works once and expires at ${{ time: expires ?? "" }}.`}
          </Text>
          {issued.nearbyOnly ? (
            <Text className="text-center text-sm text-foreground-muted">
              {gt`This server isn't reachable from other networks yet, so only a device on its network finds it. Elsewhere, enter the server's address on the device.`}
            </Text>
          ) : null}
        </>
      ) : null}
      <View className="w-full flex-row justify-center gap-2 pt-1">
        {issued && !spent ? (
          <Button
            tone="text"
            size="compact"
            label={gt`Copy`}
            onPress={() => void Clipboard.setStringAsync(issued.code)}
          />
        ) : null}
        <Button tone="text" size="compact" label={gt`New code`} onPress={onRenew} />
        <Button tone="text" size="compact" label={gt`Done`} onPress={onDone} />
      </View>
    </View>
  );
}
