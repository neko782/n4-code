import { useAtomValue } from "@effect/atom-react";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { isN4Build } from "@t3tools/n4-build";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useMessages } from "gt-react";
import { useEffect } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";

import { N4PairingApprovals } from "./N4PairingApprovals";
import { repointMovedN4Servers } from "./proxyMoves";
import { n4Environment } from "./state";

const devicesAtom = environmentAtomList("web-n4-new-device", (environmentId) =>
  n4Environment.devices({ environmentId, input: null }),
);

const SEEN_KEY = "n4code:devices-seen-through";
const SeenThrough = Schema.Record(Schema.String, Schema.Number);

export function N4NewDeviceNotice() {
  // Rides on this always-mounted N4 component so __root keeps a single N4 hook.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one-time startup repair of saved N4 addresses, outside React state
  useEffect(() => {
    if (isN4Build()) repointMovedN4Servers();
  }, []);
  return isN4Build() ? <NewDeviceNotice /> : null;
}

/**
 * Tells whoever manages an environment that a device just paired with it, so a pairing they did
 * not start does not go unnoticed. The first look at an environment only records a watermark.
 */
function NewDeviceNotice() {
  const m = useMessages();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const managed = useEnvironmentsWithScope(connected, AuthAccessWriteScope);
  const hosts = connected.filter((environment) => managed.has(environment.environmentId));
  const lists = useAtomValue(
    devicesAtom(environmentIdsKey(hosts.map((host) => host.environmentId))),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- raises imperative toasts for N4 devices this client has not announced yet
  useEffect(() => {
    const seen = readLocalStorageValue(SEEN_KEY, {}, SeenThrough);
    const next: Record<string, number> = {};
    hosts.forEach((host, index) => {
      const snapshot = AsyncResult.getOrElse(lists[index]!, () => null);
      if (snapshot === null) return;
      const devices = snapshot.devices.map((device) => ({
        ...device,
        pairedAtMs: new Date(device.pairedAt).getTime(),
      }));
      const newest = Math.max(0, ...devices.map((device) => device.pairedAtMs));
      const watermark = seen[host.environmentId];
      if (watermark === undefined || newest > watermark) next[host.environmentId] = newest;
      if (watermark === undefined) return;
      for (const device of devices.filter((candidate) => candidate.pairedAtMs > watermark)) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: m(msg`${{ device: device.name }} paired with ${{ environment: host.label }}`),
            description: m(
              msg`Key ${{ fingerprint: device.fingerprint }}. Not you? Unpair it in settings.`,
            ),
            timeout: 0,
            actionProps: {
              children: m(msg({ context: "verb, opens paired devices in settings" })`Review`),
              onClick: () =>
                void navigate({ to: "/settings/access", search: { machine: host.environmentId } }),
            },
            data: { hideCopyButton: true },
          }),
        );
      }
    });
    if (Object.keys(next).length > 0) {
      writeLocalStorageValue(SEEN_KEY, (current) => ({ ...current, ...next }), {}, SeenThrough);
    }
  });

  return <N4PairingApprovals hosts={hosts} />;
}
