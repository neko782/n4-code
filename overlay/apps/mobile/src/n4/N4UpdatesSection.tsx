import { n4ChannelOf } from "@t3tools/n4-build/release";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Linking } from "react-native";

import { ListActionRow } from "../components/ui/ListActionRow";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../features/settings/components/SettingsSwitchRow";
import {
  checkForN4Update,
  currentN4Version,
  presentN4Update,
  readAutoCheck,
  writeAutoCheck,
} from "./updates";

type Status =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | { readonly kind: "current" }
  | { readonly kind: "failed"; readonly message: string };

const openUrl = (url: string) => void Linking.openURL(url);

/** N4's update switch and manual check, on the About screen of builds CI stamped with a version. */
export function N4UpdatesSection() {
  const gt = useGT();
  const version = currentN4Version();
  const [autoCheck, setAutoCheck] = useState<boolean | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the saved switch from secure storage
  useEffect(() => {
    let live = true;
    void readAutoCheck().then((value) => {
      if (live) setAutoCheck(value);
    });
    return () => {
      live = false;
    };
  }, []);

  if (version === null) return null;
  const nightly = n4ChannelOf(version) === "nightly";

  const check = async () => {
    setStatus({ kind: "checking" });
    try {
      const update = await checkForN4Update(version);
      if (update === null) return setStatus({ kind: "current" });
      setStatus({ kind: "idle" });
      await presentN4Update(update, openUrl);
    } catch (error) {
      setStatus({
        kind: "failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <SettingsSection title={gt`Updates`}>
      <SettingsSwitchRow
        icon="arrow.clockwise"
        label={gt`Check for updates automatically`}
        subtitle={
          nightly
            ? gt`Nightly ${version}. Checks GitHub Releases when the app opens.`
            : gt`Stable ${version}. Checks GitHub Releases when the app opens.`
        }
        disabled={autoCheck === null}
        value={autoCheck ?? false}
        onValueChange={(enabled) => {
          setAutoCheck(enabled);
          void writeAutoCheck(enabled);
        }}
      />
      <ListActionRow
        icon="arrow.down.circle"
        label={gt`Check for updates`}
        description={
          status.kind === "current"
            ? gt`You have the newest version.`
            : status.kind === "failed"
              ? status.message
              : undefined
        }
        loading={status.kind === "checking"}
        onPress={() => void check()}
      />
    </SettingsSection>
  );
}
