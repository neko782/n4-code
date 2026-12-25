import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isN4Build } from "@t3tools/n4-build";
import type { useNavigate } from "@tanstack/react-router";
import { QrCodeIcon, SmartphoneIcon } from "lucide-react";

import { type CommandPaletteActionItem, ITEM_ICON_CLASS } from "~/components/CommandPalette.logic";

import { openPairDeviceDialog } from "./pairDialogStore";

type Translate = (strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>) => string;

/** N4 device control from the command palette; it acts on this app's own server. */
export function n4CommandPaletteActions(
  gt: Translate,
  environmentId: EnvironmentId | null,
  navigate: ReturnType<typeof useNavigate>,
): ReadonlyArray<CommandPaletteActionItem> {
  if (!isN4Build() || environmentId === null) return [];
  const openAccessSettings = (machine: EnvironmentId) =>
    navigate({ to: "/settings/access", search: { machine } });
  return [
    {
      kind: "action",
      value: "action:n4-pair-device",
      searchTerms: ["pair", "device", "phone", "qr", "n4", "remote"],
      title: gt`Pair a device`,
      icon: <QrCodeIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await openAccessSettings(environmentId);
        openPairDeviceDialog(environmentId);
      },
    },
    {
      kind: "action",
      value: "action:n4-devices",
      searchTerms: ["devices", "paired", "revoke", "unpair", "remote access", "pause", "n4"],
      title: gt`Manage paired devices`,
      icon: <SmartphoneIcon className={ITEM_ICON_CLASS} />,
      run: () => openAccessSettings(environmentId),
    },
  ];
}
