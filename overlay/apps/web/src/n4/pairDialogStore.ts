import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import { n4Environment } from "./state";

interface PairDeviceDialogTarget {
  readonly environmentId: EnvironmentId;
  /** Devices already paired when the dialog opened; any other is the one that just paired. */
  readonly knownDeviceIds: ReadonlySet<string> | null;
}

const pairDeviceDialogAtom = Atom.make<PairDeviceDialogTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("n4:pair-device-dialog"),
);

/** Opens the pairing dialog for `environmentId` wherever its devices section shows; null closes it. */
export function openPairDeviceDialog(environmentId: EnvironmentId | null): void {
  if (environmentId === null) {
    appAtomRegistry.set(pairDeviceDialogAtom, null);
    return;
  }
  const devices = AsyncResult.getOrElse(
    appAtomRegistry.get(n4Environment.devices({ environmentId, input: null })),
    () => null,
  );
  appAtomRegistry.set(pairDeviceDialogAtom, {
    environmentId,
    knownDeviceIds: devices ? new Set(devices.devices.map((device) => device.id)) : null,
  });
}

export const usePairDeviceDialogTarget = () => useAtomValue(pairDeviceDialogAtom);
