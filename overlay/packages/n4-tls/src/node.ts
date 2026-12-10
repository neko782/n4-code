// @effect-diagnostics nodeBuiltinImport:off - Node adapter: node:tls and the Electron addon.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { N4_TLS, PSK_LEN } from "./config.ts";
import {
  checkClientOptions,
  checkExporter,
  checkNegotiated,
  isValidIdentity,
  type TlsBackend,
  type TlsEngine,
  type TlsEngineHandlers,
} from "./engine.ts";
import { nativeBackend, type NativeTls } from "./native.ts";

// SSL_OP_NO_TICKET: without it OpenSSL issues stateless tickets that resume without the PSK.
// Node never sets SSL_OP_ALLOW_NO_DHE_KEX, so psk_ke is refused, and never enables early data.
const contextOptions = {
  minVersion: N4_TLS.version,
  maxVersion: N4_TLS.version,
  ecdhCurve: N4_TLS.group,
  ciphers: N4_TLS.ciphersuite,
  secureOptions: NodeCrypto.constants.SSL_OP_NO_TICKET,
} as const;

// Clients report the negotiated group; servers get null from Node and rely on the config.
const groupName = (info: object | null) =>
  info !== null && "name" in info && typeof info.name === "string" ? info.name : "";

// Node accepts `pskCallback` on server TLSSockets; @types/node only declares it for connect().
type ServerSocketOptions = NodeTls.TLSSocketOptions & {
  readonly pskCallback: (socket: NodeTls.TLSSocket, identity: string) => Buffer | null;
};

function nodeEngine(
  role: "client" | "server",
  handlers: TlsEngineHandlers,
  open: (carrier: NodeStream.Duplex) => NodeTls.TLSSocket,
  identity: () => string | undefined,
): TlsEngine {
  let ended = false;
  let secured = false;
  // Node may emit the client's first record before 'secure' when both arrive in one read.
  const early: Uint8Array[] = [];
  const finish = (error?: string) => {
    if (ended) return;
    ended = true;
    handlers.closed(error);
  };
  const carrier = new NodeStream.Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      if (!ended) handlers.ciphertext(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length));
      callback();
    },
    // TLSSocket ends its carrier once close_notify has been written to it.
    final(callback) {
      callback();
      finish();
      socket.destroy();
    },
  });
  const socket = open(carrier);
  const onSecure = () => {
    // A PSK handshake is reported as a resumed session and carries no peer certificate.
    if (!socket.isSessionReused() || Object.keys(socket.getPeerCertificate()).length > 0) {
      socket.destroy();
      return finish("handshake did not use the PSK");
    }
    const info = {
      group: groupName(socket.getEphemeralKeyInfo()),
      cipher: socket.getCipher()?.standardName ?? "",
      identity: identity(),
    };
    const violation = checkNegotiated(info, { groupUnknown: role === "server" });
    if (violation) {
      socket.destroy();
      return finish(violation);
    }
    secured = true;
    handlers.secure(info);
    for (const bytes of early.splice(0)) handlers.plaintext(bytes);
  };
  socket.on(role === "server" ? "secure" : "secureConnect", onSecure);
  socket.on("data", (chunk: Buffer) => {
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length);
    if (secured) handlers.plaintext(bytes);
    else early.push(bytes);
  });
  socket.on("end", () => finish());
  socket.on("close", () => finish("closed"));
  socket.on("error", (error) => finish(error.message));
  return {
    receive: (ciphertext) => {
      if (!ended) carrier.push(ciphertext);
    },
    write: (plaintext) => {
      if (!ended) socket.write(plaintext);
    },
    exportKeyingMaterial: (label, length) => {
      checkExporter(label, length);
      if (!secured || ended) throw new Error("not connected");
      // TLS 1.3 derives the same output for an empty context as for none (RFC 8446 §7.5).
      const bytes = socket.exportKeyingMaterial(length, label, Buffer.alloc(0));
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
    },
    close: () => {
      if (!ended) socket.end();
    },
  };
}

/** node:tls on the process's own OpenSSL (3.5+). Not for Electron, whose BoringSSL can't. */
export const nodeTlsBackend: TlsBackend = {
  name: "node:tls",
  client: (options, handlers) => {
    checkClientOptions(options);
    return nodeEngine(
      "client",
      handlers,
      (carrier) =>
        NodeTls.connect({
          ...contextOptions,
          socket: carrier,
          pskCallback: () => ({ psk: Buffer.from(options.psk), identity: options.identity }),
          // Only called when the server presented a certificate, which N4 never accepts.
          checkServerIdentity: () => new Error("certificate offered instead of the PSK"),
        }),
      () => undefined,
    );
  },
  server: (options, handlers) => {
    let identity: string | undefined;
    return nodeEngine(
      "server",
      handlers,
      (carrier) =>
        new NodeTls.TLSSocket(carrier, {
          isServer: true,
          secureContext: NodeTls.createSecureContext(contextOptions),
          pskCallback: (_socket, presented) => {
            const psk = isValidIdentity(presented) ? options.lookup(presented) : undefined;
            // An unknown id gets a random key, so the binder fails exactly like a wrong PSK and
            // the alert never tells a prober which ids are paired.
            if (psk?.length !== PSK_LEN) return NodeCrypto.randomBytes(PSK_LEN);
            identity = presented;
            return Buffer.from(psk);
          },
        } satisfies ServerSocketOptions as NodeTls.TLSSocketOptions),
      () => identity,
    );
  },
};

/** Loads the Electron addon built by scripts/build-addon.ts. */
export function addonBackend(path: string): TlsBackend {
  const binding = NodeModule.createRequire(import.meta.url)(path) as NativeTls<unknown>;
  return nativeBackend(`n4tls addon (${binding.opensslVersion()})`, binding);
}

/** Where the Electron app put the addon; the desktop main process sets it for itself and the backend. */
export const ADDON_PATH_ENV = "N4_TLS_ADDON";

let selected: TlsBackend | undefined;

/**
 * Electron (main process or Electron-as-Node backend) uses the addon; plain Node uses node:tls.
 * There is no fallback: an Electron process without the addon can't speak N4 TLS.
 */
export function defaultNodeBackend(): TlsBackend {
  if (selected) return selected;
  if (process.versions.electron === undefined) return (selected = nodeTlsBackend);
  const path = process.env[ADDON_PATH_ENV];
  if (!path) throw new Error(`${ADDON_PATH_ENV} is not set; Electron can't run N4 TLS without it`);
  return (selected = addonBackend(path));
}
