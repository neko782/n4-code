// @effect-diagnostics extendsNativeError:off - Plain runtime shared with React Native, outside any Effect runtime.
import { EXPORTER_LABEL, EXPORTER_MAX_LEN, N4_TLS, PSK_IDENTITY, PSK_LEN } from "./config.ts";

/** What a finished handshake negotiated. */
export interface TlsInfo {
  readonly group: string;
  readonly cipher: string;
  /** Server side: the PSK identity the client presented. */
  readonly identity?: string | undefined;
}

export interface TlsEngineHandlers {
  /** Ciphertext for the carrier. */
  readonly ciphertext: (bytes: Uint8Array) => void;
  readonly plaintext: (bytes: Uint8Array) => void;
  readonly secure: (info: TlsInfo) => void;
  /** The connection ended: an error, or the peer's close_notify when `error` is undefined. */
  readonly closed: (error?: string) => void;
}

/** One TLS connection run in memory; ciphertext moves through the handlers and `receive`. */
export interface TlsEngine {
  readonly receive: (ciphertext: Uint8Array) => void;
  readonly write: (plaintext: Uint8Array) => void;
  /**
   * After `secure`: `length` bytes of the RFC 8446 §7.5 exporter for `label`, without a context.
   * Both ends of one connection get the same bytes; any other connection gets different ones.
   */
  readonly exportKeyingMaterial: (label: string, length: number) => Uint8Array;
  /**
   * Sends close_notify after pending writes and releases the connection. Ciphertext may still
   * arrive through `ciphertext` until `closed` is called, which happens exactly once either way.
   */
  readonly close: () => void;
}

export interface TlsClientOptions {
  readonly identity: string;
  readonly psk: Uint8Array;
}

export interface TlsServerOptions {
  /** The PSK for a client identity, or undefined to refuse it. Must answer synchronously. */
  readonly lookup: (identity: string) => Uint8Array | undefined;
}

export interface TlsBackend {
  readonly name: string;
  readonly client: (options: TlsClientOptions, handlers: TlsEngineHandlers) => TlsEngine;
  readonly server: (options: TlsServerOptions, handlers: TlsEngineHandlers) => TlsEngine;
}

export class TlsPolicyError extends Error {
  override readonly name = "TlsPolicyError";
}

export function checkClientOptions(options: TlsClientOptions): void {
  if (!PSK_IDENTITY.test(options.identity)) throw new TlsPolicyError("bad PSK identity");
  if (options.psk.length !== PSK_LEN) throw new TlsPolicyError("bad PSK length");
}

/**
 * Every backend reports what it negotiated, and both ends refuse anything but the policy. The
 * backends are configured so nothing else can be negotiated; this catches a backend that isn't.
 */
export function checkNegotiated(
  info: TlsInfo,
  options: { readonly groupUnknown?: boolean } = {},
): string | undefined {
  if (info.cipher !== N4_TLS.ciphersuite) return `negotiated ${info.cipher || "no suite"}`;
  // Only node:tls servers can't report the group (their config allows only this one). Anywhere
  // else no group means psk_ke, which has no forward secrecy.
  if (info.group === "" && options.groupUnknown === true) return undefined;
  if (info.group !== N4_TLS.group) return `negotiated ${info.group || "no group"}`;
  return undefined;
}

export const isValidIdentity = (identity: string) => PSK_IDENTITY.test(identity);

/** Labels are printable ASCII, so every backend hashes the same bytes. */
export function checkExporter(label: string, length: number): void {
  if (!EXPORTER_LABEL.test(label)) throw new TlsPolicyError("bad exporter label");
  if (!Number.isInteger(length) || length < 1 || length > EXPORTER_MAX_LEN) {
    throw new TlsPolicyError("bad exporter length");
  }
}
