// @effect-diagnostics nodeBuiltinImport:off - Real sockets, both backends and the openssl CLI.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { N4_TLS } from "./config.ts";
import { checkExporter, checkNegotiated, type TlsBackend } from "./engine.ts";
import type { NativeTls } from "./native.ts";
import { nodeTlsBackend } from "./node.ts";
import {
  ADDON,
  addonBuilt,
  backends,
  clientBackends,
  clientExchange,
  clientHandshake,
  connectedPair,
  IDENTITY,
  opensslCli,
  PSK,
  PSK_HEX,
  sClient,
  sServer,
  startEchoServer,
  type EchoServer,
} from "./tls.testkit.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function echoServer(backend: Parameters<typeof startEchoServer>[0]): Promise<EchoServer> {
  const server = await startEchoServer(backend);
  cleanups.push(server.close);
  return server;
}

const pairs = backends().flatMap((server) =>
  clientBackends().map((client) => ({ server, client, name: `${client.name} → ${server.name}` })),
);

describe.each(pairs)("interop $name", ({ server, client }) => {
  it("negotiates the hybrid group and ChaCha20-Poly1305 with the PSK", async () => {
    const echo = await echoServer(server);
    const { info, reply } = await clientExchange(client, echo.port, { text: "ping" });
    expect(info).toMatchObject({ group: N4_TLS.group, cipher: N4_TLS.ciphersuite });
    expect(reply).toBe("echo:ping");
    expect(echo.accepted).toEqual([
      expect.objectContaining({ cipher: N4_TLS.ciphersuite, identity: IDENTITY }),
    ]);
  });

  it("fails on a wrong PSK and on an unknown identity", async () => {
    const echo = await echoServer(server);
    await expect(
      clientExchange(client, echo.port, { psk: new Uint8Array(32).fill(8) }),
    ).rejects.toThrow();
    await expect(clientExchange(client, echo.port, { identity: "stranger" })).rejects.toThrow();
    expect(echo.received).toEqual([]);
  });

  it("locks out a device as soon as its PSK is removed", async () => {
    const echo = await echoServer(server);
    await clientExchange(client, echo.port);
    echo.keys = new Map();
    await expect(clientExchange(client, echo.port)).rejects.toThrow();
  });

  it("exports the same keying material on both ends, and other material on another connection", async () => {
    const first = await connectedPair(server, client);
    const second = await connectedPair(server, client);
    const exported = first.client.exportKeyingMaterial(EXPORTER_LABEL, 32);
    expect(exported).toHaveLength(32);
    expect(first.server.exportKeyingMaterial(EXPORTER_LABEL, 32)).toEqual(exported);
    expect(second.client.exportKeyingMaterial(EXPORTER_LABEL, 32)).not.toEqual(exported);
    expect(first.client.exportKeyingMaterial("EXPORTER-n4code other", 32)).not.toEqual(exported);
    for (const end of [first, second]) {
      end.client.close();
      end.server.close();
    }
  });
});

const EXPORTER_LABEL = "EXPORTER-n4code test";

describe("exporter arguments", () => {
  it("are printable labels of 1 to 64 characters and lengths of 1 to 64 bytes", () => {
    expect(() => checkExporter(EXPORTER_LABEL, 64)).not.toThrow();
    expect(() => checkExporter("", 8)).toThrow(/label/);
    expect(() => checkExporter("x".repeat(65), 8)).toThrow(/label/);
    expect(() => checkExporter("tab\there", 8)).toThrow(/label/);
    expect(() => checkExporter(EXPORTER_LABEL, 0)).toThrow(/length/);
    expect(() => checkExporter(EXPORTER_LABEL, 65)).toThrow(/length/);
    expect(() => checkExporter(EXPORTER_LABEL, 1.5)).toThrow(/length/);
  });
});

async function clientHello(identity: string, psk: Uint8Array) {
  let client: ReturnType<TlsBackend["client"]> | undefined;
  const hello = await new Promise<Uint8Array>((resolve) => {
    const ignore = () => undefined;
    client = nodeTlsBackend.client(
      { identity, psk },
      { ciphertext: resolve, plaintext: ignore, secure: ignore, closed: ignore },
    );
  });
  client?.close();
  return hello;
}

/** Everything `server` sends back to one ClientHello for `identity` and `psk`, until it gives up. */
async function serverReply(server: TlsBackend, identity: string, psk: Uint8Array) {
  const hello = await clientHello(identity, psk);
  const reply: Uint8Array[] = [];
  await new Promise<void>((resolve) => {
    const ignore = () => undefined;
    const engine = server.server(
      { lookup: (presented) => (presented === IDENTITY ? PSK : undefined) },
      {
        ciphertext: (bytes) => reply.push(bytes.slice()),
        plaintext: ignore,
        secure: ignore,
        closed: () => resolve(),
      },
    );
    engine.receive(hello);
  });
  return Buffer.concat(reply);
}

describe.each(backends())("$name server failure alerts", (server) => {
  it("look the same for an unknown device and a wrong PSK", async () => {
    const unknown = await serverReply(server, "stranger", PSK);
    const wrongPsk = await serverReply(server, IDENTITY, new Uint8Array(32).fill(8));
    expect(unknown.length).toBeGreaterThan(0);
    expect(unknown).toEqual(wrongPsk);
  });
});

describe.skipIf(!addonBuilt)("addon handles", () => {
  it("survive being freed from inside their own lookup", async () => {
    const binding = NodeModule.createRequire(import.meta.url)(ADDON) as NativeTls<object>;
    const hello = await clientHello(IDENTITY, PSK);
    let busy: unknown;
    const handle: object = binding.serverNew!(N4_TLS.group, N4_TLS.ciphersuite, () => {
      binding.free(handle);
      try {
        binding.takeOutput(handle);
      } catch (error) {
        busy = error;
      }
      return PSK;
    });
    binding.feed(handle, hello);
    expect(() => binding.handshake(handle)).not.toThrow(/busy/);
    expect(String(busy)).toMatch(/busy|closed/);
    expect(() => binding.handshake(handle)).toThrow(/closed/);
    binding.free(handle);
  });
  it("refuse to export before the handshake and outside the limits", () => {
    const binding = NodeModule.createRequire(import.meta.url)(ADDON) as NativeTls<object>;
    const handle = binding.clientNew(
      N4_TLS.group,
      N4_TLS.ciphersuite,
      new TextEncoder().encode(IDENTITY),
      PSK,
    );
    try {
      expect(() => binding.exportKeyingMaterial(handle, EXPORTER_LABEL, 32)).toThrow(
        /export unavailable/,
      );
      expect(() => binding.exportKeyingMaterial(handle, EXPORTER_LABEL, 65)).toThrow(/invalid/);
      expect(() => binding.exportKeyingMaterial(handle, "x".repeat(65), 8)).toThrow(/invalid/);
      expect(() => binding.exportKeyingMaterial(handle, EXPORTER_LABEL, -1)).toThrow(/invalid/);
    } finally {
      binding.free(handle);
    }
  });
  it("refuse to export a non-printable label, or after a shutdown", () => {
    const binding = NodeModule.createRequire(import.meta.url)(ADDON) as NativeTls<object>;
    const client = binding.clientNew(
      N4_TLS.group,
      N4_TLS.ciphersuite,
      new TextEncoder().encode(IDENTITY),
      PSK,
    );
    const server = binding.serverNew!(N4_TLS.group, N4_TLS.ciphersuite, () => PSK);
    try {
      const done = { client: false, server: false };
      for (let round = 0; round < 8 && !(done.client && done.server); round++) {
        done.client ||= binding.handshake(client);
        binding.feed(server, binding.takeOutput(client));
        done.server ||= binding.handshake(server);
        binding.feed(client, binding.takeOutput(server));
      }
      expect(done).toEqual({ client: true, server: true });
      expect(binding.exportKeyingMaterial(client, EXPORTER_LABEL, 32)).toHaveLength(32);
      expect(() => binding.exportKeyingMaterial(client, "EXPORTER-n4\x01", 32)).toThrow(
        /export unavailable/,
      );
      binding.shutdown(client);
      expect(() => binding.exportKeyingMaterial(client, EXPORTER_LABEL, 32)).toThrow(
        /export unavailable/,
      );
    } finally {
      binding.free(client);
      binding.free(server);
    }
  });
});

describe("negotiated policy check", () => {
  const suite = N4_TLS.ciphersuite;
  it("refuses a handshake without a group (psk_ke) unless the backend can't report one", () => {
    expect(checkNegotiated({ group: "", cipher: suite })).toMatch(/no group/);
    expect(checkNegotiated({ group: "", cipher: suite }, { groupUnknown: true })).toBeUndefined();
    expect(checkNegotiated({ group: "X25519", cipher: suite }, { groupUnknown: true })).toMatch(
      /X25519/,
    );
    expect(checkNegotiated({ group: N4_TLS.group, cipher: suite })).toBeUndefined();
  });
});

const sessionFile = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n4-tls-"));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return NodePath.join(dir, "session.pem");
};

const psk = ["-psk_identity", IDENTITY, "-psk", PSK_HEX];

describe.runIf(opensslCli).each(backends())("$name server against openssl s_client", (backend) => {
  it("accepts the policy", async () => {
    const echo = await echoServer(backend);
    const result = await sClient(echo.port, [...psk, "-groups", N4_TLS.group]);
    expect(result.output).toContain(`Negotiated TLS1.3 group: ${N4_TLS.group}`);
    expect(result.output).toContain(`Cipher is ${N4_TLS.ciphersuite}`);
    expect(result.output).toContain("echo:hi");
  });

  it.each([
    ["another group", ["-groups", "X25519:secp384r1:X25519MLKEM768"]],
    ["psk_ke with no shared group", ["-groups", "X25519", "-allow_no_dhe_kex"]],
    ["an AES-256-only peer", ["-groups", N4_TLS.group, "-ciphersuites", "TLS_AES_256_GCM_SHA384"]],
    ["TLS 1.2", ["-groups", N4_TLS.group, "-no_tls1_3"]],
  ])("refuses %s", async (_name, args) => {
    const echo = await echoServer(backend);
    const result = await sClient(echo.port, [...psk, ...args]);
    expect(result.code).not.toBe(0);
    expect(result.output).not.toContain("echo:");
    expect(echo.received).toEqual([]);
  });

  it("refuses a wrong PSK and an unknown identity", async () => {
    const echo = await echoServer(backend);
    const wrong = await sClient(echo.port, ["-psk_identity", IDENTITY, "-psk", "aa".repeat(32)]);
    const unknown = await sClient(echo.port, ["-psk_identity", "stranger", "-psk", PSK_HEX]);
    for (const result of [wrong, unknown]) {
      expect(result.code).not.toBe(0);
      expect(result.output).not.toContain("echo:");
    }
    expect(echo.received).toEqual([]);
  });

  it("never resumes from a ticket, so a revoked device can't get back in", async () => {
    const echo = await echoServer(backend);
    const file = sessionFile();
    const first = await sClient(echo.port, [...psk, "-groups", N4_TLS.group, "-sess_out", file]);
    expect(first.output).toContain("echo:hi");
    echo.keys = new Map();
    if (NodeFS.existsSync(file)) {
      const resumed = await sClient(echo.port, ["-groups", N4_TLS.group, "-sess_in", file]);
      expect(resumed.output).not.toContain("Reused, TLSv1.3");
      expect(resumed.output).not.toContain("echo:");
    }
    expect(echo.received).toEqual(["hi\n"]);
  });

  it("accepts no early data", async () => {
    const echo = await echoServer(backend);
    const file = sessionFile();
    const early = sessionFile().replace("session.pem", "early.txt");
    NodeFS.writeFileSync(early, "early\n");
    await sClient(echo.port, [...psk, "-groups", N4_TLS.group, "-sess_out", file]);
    const results = [
      await sClient(echo.port, [...psk, "-groups", N4_TLS.group, "-early_data", early]),
    ];
    if (NodeFS.existsSync(file)) {
      results.push(
        await sClient(echo.port, ["-groups", N4_TLS.group, "-sess_in", file, "-early_data", early]),
      );
    }
    for (const result of results) expect(result.output).not.toContain("Early data was accepted");
    expect(echo.received.some((text) => text.includes("early"))).toBe(false);
  });
});

describe.runIf(opensslCli).each(clientBackends())(
  "$name client against openssl s_server",
  (backend) => {
    const serve = async (args: ReadonlyArray<string>) => {
      const server = await sServer(args);
      cleanups.push(server.close);
      return server;
    };

    it("completes with the policy", async () => {
      const server = await serve([...psk, "-nocert", "-groups", N4_TLS.group]);
      await expect(clientHandshake(backend, server.port)).resolves.toMatchObject({
        group: N4_TLS.group,
        cipher: N4_TLS.ciphersuite,
      });
    });

    it("exports what OpenSSL's own exporter does for the same connection", async () => {
      const server = await serve([
        ...psk,
        "-nocert",
        "-groups",
        N4_TLS.group,
        "-keymatexport",
        EXPORTER_LABEL,
        "-keymatexportlen",
        "32",
      ]);
      let exported = "";
      await clientHandshake(backend, server.port, {
        onSecure: (connection) => {
          exported = Buffer.from(connection.exportKeyingMaterial(EXPORTER_LABEL, 32)).toString(
            "hex",
          );
        },
      });
      await expect.poll(() => server.output()).toMatch(/Keying material: [0-9A-F]{64}/);
      expect(/Keying material: ([0-9A-F]{64})/.exec(server.output())?.[1]?.toLowerCase()).toBe(
        exported,
      );
    });

    it.each([
      ["only offers another group", [...psk, "-nocert", "-groups", "X25519"]],
      ["only offers AES-256", [...psk, "-nocert", "-ciphersuites", "TLS_AES_256_GCM_SHA384"]],
      ["has a different PSK", ["-psk_identity", IDENTITY, "-psk", "bb".repeat(32), "-nocert"]],
      ["presents a certificate instead of the PSK", ["-groups", N4_TLS.group]],
    ])("fails when the server %s", async (_name, args) => {
      const extra = args.includes("-nocert") ? [] : certificateArgs();
      const server = await serve([...args, ...extra]);
      await expect(clientHandshake(backend, server.port)).rejects.toThrow();
    });
  },
);

function certificateArgs(): string[] {
  const dir = NodePath.join(import.meta.dirname, "fixtures");
  return ["-cert", NodePath.join(dir, "cert.pem"), "-key", NodePath.join(dir, "key.pem")];
}

it("uses the same PSK identity rules on both ends", async () => {
  const [first] = backends();
  expect(() =>
    first!.client(
      { identity: "bad identity", psk: PSK },
      {
        ciphertext: () => undefined,
        plaintext: () => undefined,
        secure: () => undefined,
        closed: () => undefined,
      },
    ),
  ).toThrow("bad PSK identity");
});
