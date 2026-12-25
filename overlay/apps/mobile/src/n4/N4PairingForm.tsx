import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { type ComponentType, useState } from "react";
import { Linking, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, type AppTextInputProps } from "../components/ui/AppText";
import * as Dialog from "../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../components/ui/ScreenScrollView";
import { buildPairingUrl } from "../features/connection/pairing";
import { SettingsScreen } from "../features/settings/components/SettingsScreen";
import { leaveSettingsPage } from "../features/settings/settings-navigation";
import { workspaceHasColumns } from "../features/layout/workspace/workspace-selection-store";
import { cn } from "../lib/cn";
import { useRemoteConnections } from "../state/use-remote-environment-registry";
import { forgetN4Server, pairN4Server, type N4PairFailure } from "./remotes";

const CODE_PATTERN = /n4pair:[a-z2-7-]+/i;

function failureText(gt: ReturnType<typeof useGT>, reason: N4PairFailure): string {
  switch (reason) {
    case "invalid-code":
      return gt`That is not an N4 pairing code. It starts with n4pair:.`;
    case "not-found":
      return gt`Couldn't find the server for this code. Enter its address.`;
    case "bad-address":
      return gt`That address doesn't look like a server address.`;
    case "rejected":
      return gt`The server didn't accept this code. It may have expired or been used already.`;
    case "unreachable":
      return gt`Couldn't reach the server. Check that it is running with remote access on, and the address if you entered one.`;
    case "unexpected":
      return gt`Something went wrong while pairing. Create a new code and try again.`;
    case "declined":
      return gt`Pairing was declined on the server.`;
    case "timeout":
      return gt`Pairing timed out because nobody answered on the server. Create a new code and try again.`;
  }
}

/** Pairs this phone with an N4 server from its one-time code, then saves it as an environment. */
export function N4PairingForm({
  routeFor,
  ScanCard,
  InputRow,
}: {
  readonly routeFor: EnvironmentId | undefined;
  /** Upstream's scan card and input row, passed in so this file adds no import cycle. */
  readonly ScanCard: ComponentType<{
    readonly compact: boolean;
    readonly cameraActive: boolean;
    readonly caption?: string;
    readonly onScan: (result: { readonly data: string }) => void;
    readonly onScanPress: () => void;
  }>;
  readonly InputRow: ComponentType<
    Omit<AppTextInputProps, "accessibilityLabel" | "className"> & { readonly label: string }
  >;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { onConnectPress } = useRemoteConnections();
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const focused = useIsFocused();
  const [code, setCode] = useState("");
  const [address, setAddress] = useState("");
  const [scanned, setScanned] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmationCode, setConfirmationCode] = useState<string | null>(null);

  const handleScanPress = async () => {
    const permission = await requestCameraPermission();
    if (permission.granted) {
      setScanned(false);
      return;
    }
    if (permission.canAskAgain) return;
    Dialog.alert(
      gt`Camera access needed`,
      gt`Camera access was denied for this app. Open Settings to enable it.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
  };

  const handleScan = ({ data }: { readonly data: string }) => {
    const found = CODE_PATTERN.exec(data)?.[0];
    if (!found) return;
    setCode(found);
    setScanned(true);
    setError(null);
  };

  /** Resolves with an error to show, or null once the environment is saved. */
  const pairAndConnect = async (): Promise<string | null> => {
    const paired = await pairN4Server({
      code: code.trim(),
      address: address.trim(),
      onConfirmationCode: setConfirmationCode,
    });
    setConfirmationCode(null);
    if (paired.type === "failed") return failureText(gt, paired.reason);
    const outcome = await onConnectPress(
      buildPairingUrl(paired.httpBaseUrl, paired.credential),
      routeFor,
    );
    if (outcome.ok) return null;
    await forgetN4Server(paired.httpBaseUrl);
    return outcome.error ?? gt`Failed to add backend.`;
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
    if (!navigation.isFocused()) return;
    void Haptics.notificationAsync(
      failure === null
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Error,
    );
    if (failure !== null) return;
    if (!navigation.canGoBack()) navigation.dispatch(StackActions.replace("Home"));
    else leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsEnvironments");
  };

  const disabled = pending || code.trim() === "";

  return (
    <SettingsScreen
      title={gt`Add environment`}
      actions={[
        {
          accessibilityLabel: pending
            ? gt({ context: "connection status" })`Connecting`
            : gt`Add environment`,
          loading: pending,
          icon: "checkmark",
          disabled,
          onPress: () => void submit(),
        },
      ]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 4,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <View collapsable={false} className="gap-6.5">
          {pending && confirmationCode ? (
            <View
              collapsable={false}
              accessibilityLiveRegion="polite"
              className="items-center gap-2 rounded-[26px] border-continuous bg-grouped-card px-4 py-5"
            >
              <Text className="text-center text-sm text-foreground-muted">
                <T>Confirm this code on your computer:</T>
              </Text>
              <Text selectable className="font-mono text-3xl font-t3-bold text-foreground">
                {confirmationCode}
              </Text>
            </View>
          ) : null}
          <ScanCard
            compact={false}
            cameraActive={cameraPermission?.granted === true && focused && !scanned}
            caption={gt`Scan the code from Settings → Sharing & access or the n4 pair command`}
            onScan={handleScan}
            onScanPress={() => void handleScanPress()}
          />
          <View collapsable={false} className="gap-2">
            <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
              <T>Or enter it</T>
            </Text>
            <View
              collapsable={false}
              className={cn(
                "overflow-hidden rounded-[26px] border-continuous border bg-grouped-card",
                error ? "border-danger-foreground" : "border-transparent",
              )}
            >
              <InputRow
                label={gt({ context: "pairing code field" })`Code`}
                placeholder="n4pair:…"
                value={code}
                onChangeText={(value) => {
                  setCode(value);
                  setError(null);
                }}
              />
              <View className="ml-4 border-t border-border-subtle" />
              <InputRow
                label={gt`Address`}
                keyboardType="url"
                placeholder={gt`Optional`}
                returnKeyType="go"
                value={address}
                onChangeText={(value) => {
                  setAddress(value);
                  setError(null);
                }}
                onSubmitEditing={() => {
                  if (!disabled) void submit();
                }}
              />
            </View>
            <Text
              accessibilityLiveRegion="polite"
              className={cn(
                "px-4 text-sm leading-normal",
                error ? "text-danger-foreground" : "text-foreground-muted",
              )}
            >
              {error ??
                gt`The connection is end-to-end encrypted. Enter the server's address, such as its LAN address or tunnel URL, only when it isn't found on its own.`}
            </Text>
          </View>
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}
