import { isN4Build } from "@t3tools/n4-build";
import type { NavigationProp } from "@react-navigation/native";
import type { useGT } from "gt-react-native";

import type { CommandPaletteItem } from "../features/keyboard/commandPaletteItems";
import { openSettings } from "../features/settings/settings-navigation";
import type { RootStackNavigation } from "../lib/root-stack-reset";
import type { useSavedRemoteConnections } from "../state/use-remote-environment-registry";

export function n4PaletteActions(
  gt: ReturnType<typeof useGT>,
  connections: ReturnType<typeof useSavedRemoteConnections>["savedConnectionsById"],
  navigation: Pick<NavigationProp<ReactNavigation.RootParamList>, "navigate"> & RootStackNavigation,
): CommandPaletteItem[] {
  if (!isN4Build()) return [];
  return [
    {
      key: "n4Pair",
      kind: "action",
      title: gt`Pair with a server`,
      searchTerms: ["n4", "pairing", "code", "qr", "connect"],
      run: () => navigation.navigate("ConnectionsNew"),
    },
    ...Object.values(connections).map((connection): CommandPaletteItem => ({
      key: `n4Devices:${connection.environmentId}`,
      kind: "action",
      title: gt`Paired devices`,
      detail: connection.environmentLabel,
      searchTerms: ["n4", "devices", "unpair", "remote access", "pair a device"],
      run: () =>
        openSettings(navigation, "SettingsEnvironmentDetail", {
          environmentId: connection.environmentId,
        }),
    })),
  ];
}
