// @effect-diagnostics nodeBuiltinImport:off -- tiny dependency-free helper shared with non-Effect entrypoints.
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { remoteDeviceScript } from "../../../apps/server/src/device/sshDeviceScript.ts";
import { buildRemoteLaunchScript } from "../../ssh/src/tunnel.ts";
import { isN4Build, n4LoopbackConfig, remoteHomeScript } from "./index.ts";
import { resolveN4Home } from "./node.ts";

describe("n4 build flag", () => {
  it("reads N4_BUILD", () => {
    expect(isN4Build({})).toBe(false);
    expect(isN4Build({ N4_BUILD: "1" })).toBe(true);
    expect(isN4Build({ N4_BUILD: "0" })).toBe(false);
  });

  it("resolves the N4 home without touching ~/.t3", () => {
    expect(resolveN4Home("/home/u", {})).toBe(NodePath.join("/home/u", ".n4"));
    expect(resolveN4Home("/home/u", { N4CODE_HOME: "/data/n4" })).toBe("/data/n4");
    expect(resolveN4Home("/home/u", { T3CODE_HOME: "/home/u/.t3" })).not.toContain(".t3");
  });
});

describe("n4LoopbackConfig", () => {
  it("pins the listener to loopback and turns off LAN and Tailscale exposure", () => {
    expect(
      n4LoopbackConfig({
        host: "0.0.0.0",
        privateNetworkOnly: true,
        tailscaleServeEnabled: true,
        port: 3773,
      }),
    ).toEqual({ host: "127.0.0.1", tailscaleServeEnabled: false, port: 3773 });
  });
});

describe("SSH scripts", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("keeps an N4 build out of ~/.t3 on the remote machine", () => {
    vi.stubEnv("N4_BUILD", "1");
    const script = buildRemoteLaunchScript({ archiveVersion: "1.2.3" });
    expect(script).toContain('DEFAULT_SERVER_HOME="$HOME/.n4"');
    expect(script).not.toMatch(/\.t3\b/);
  });

  it("keeps the device host out of ~/.t3 on the remote machine", () => {
    vi.stubEnv("N4_BUILD", "1");
    const script = remoteHomeScript(remoteDeviceScript("owner", "start"));
    expect(script).toMatch(/os\.homedir\(\), ["']\.n4["']/);
    expect(script).not.toMatch(/["'/]\.t3\b/);
  });
});
