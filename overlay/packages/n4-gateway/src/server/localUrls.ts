import type { NetworkInterfaceInfo } from "node:os";

// Networks that exist only inside this machine: containers, virtual machines and hypervisors. VPN
// interfaces stay, since the other devices on a mesh VPN can reach this one there.
const INTERNAL_NETWORK =
  /^(docker|br-|veth|virbr|vnet|vmnet|vboxnet|podman|cni|flannel|cali|lxc|lxd|incus|waydroid|bridge\d|vEthernet|VMware|VirtualBox)/i;
// A directory record holds 1 KiB, and devices try every address in it.
const MAX_LOCAL_URLS = 6;

/** The URLs a gateway listening on `host` answers on this machine's IPv4 networks. */
export function localGatewayUrls(
  host: string,
  port: number,
  interfaces: Readonly<Record<string, ReadonlyArray<NetworkInterfaceInfo> | undefined>>,
): ReadonlyArray<string> {
  const anywhere = host === "0.0.0.0" || host === "::" || host === "";
  return Object.entries(interfaces)
    .filter(([name]) => !anywhere || !INTERNAL_NETWORK.test(name))
    .flatMap(([, entries]) => entries ?? [])
    .filter(
      (entry) =>
        entry.family === "IPv4" &&
        !entry.internal &&
        !entry.address.startsWith("169.254.") &&
        (anywhere || entry.address === host),
    )
    .slice(0, MAX_LOCAL_URLS)
    .map((entry) => `ws://${entry.address}:${port}`);
}
