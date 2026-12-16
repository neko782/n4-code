import type { NetworkInterfaceInfo } from "node:os";

import { describe, expect, it } from "vite-plus/test";

import { localGatewayUrls } from "./localUrls.ts";

const ipv4 = (address: string, internal = false): NetworkInterfaceInfo => ({
  address,
  netmask: "255.255.255.0",
  family: "IPv4",
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/24`,
});

const interfaces = {
  lo: [ipv4("127.0.0.1", true)],
  wlan0: [
    ipv4("192.168.1.20"),
    { ...ipv4("fe80::1"), family: "IPv6" as const, scopeid: 2 },
    ipv4("169.254.3.4"),
  ],
  docker0: [ipv4("172.17.0.1")],
  "br-5ff18c10606c": [ipv4("172.18.0.1")],
  tailscale0: [ipv4("100.101.102.103")],
};

describe("localGatewayUrls", () => {
  it("lists the networks other devices may share, not the machine's own", () => {
    expect(localGatewayUrls("0.0.0.0", 4774, interfaces)).toEqual([
      "ws://192.168.1.20:4774",
      "ws://100.101.102.103:4774",
    ]);
  });

  it("lists only the address the gateway is bound to", () => {
    expect(localGatewayUrls("172.17.0.1", 4774, interfaces)).toEqual(["ws://172.17.0.1:4774"]);
    expect(localGatewayUrls("127.0.0.1", 4774, interfaces)).toEqual([]);
  });
});
