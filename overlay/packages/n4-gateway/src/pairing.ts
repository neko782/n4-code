import { blake2b } from "@noble/hashes/blake2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

/** The port the gateway listens on unless configured otherwise. */
export const N4_GATEWAY_DEFAULT_PORT = 3774;
export const PAIRING_CODE_PREFIX = "n4pair:";
export const PAIRING_SECRET_LEN = 32;
/** The gateway path a pairing device connects to, followed by the code's lookup id. */
export const PAIRING_PATH_PREFIX = "/pair/";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const encoder = new TextEncoder();

/** RFC 4648 base32, lowercase, unpadded. */
export function encodeBase32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function decodeBase32(text: string): Uint8Array | undefined {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    const value = BASE32.indexOf(char);
    if (value < 0) return undefined;
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export function encodePairingCode(secret: Uint8Array): string {
  return PAIRING_CODE_PREFIX + encodeBase32(secret);
}

/** Accepts a scanned or pasted code, ignoring case, whitespace and dashes. */
export function decodePairingCode(text: string): Uint8Array | undefined {
  const normalized = text.trim().toLowerCase().replace(/[\s-]/g, "");
  if (!normalized.startsWith(PAIRING_CODE_PREFIX)) return undefined;
  const secret = decodeBase32(normalized.slice(PAIRING_CODE_PREFIX.length));
  return secret?.length === PAIRING_SECRET_LEN ? secret : undefined;
}

const derive = (secret: Uint8Array, info: string, length: number) =>
  hkdf(blake2b, secret, undefined, encoder.encode(info), length);

/** Names a pending code on the wire without revealing anything about it. */
export const pairingLookupId = (secret: Uint8Array): string =>
  bytesToHex(derive(secret, "n4code pairing lookup", 16));

/** The NNhfs+psk0 PSK; only a holder of the code completes the handshake. */
export const pairingPsk = (secret: Uint8Array): Uint8Array =>
  derive(secret, "n4code pairing psk", 32);

/** Short, stable label for a device key, shown next to its name. */
export function keyFingerprint(publicKey: Uint8Array): string {
  const hex = bytesToHex(blake2b(publicKey, { dkLen: 8 }));
  return hex.match(/.{4}/g)!.join(" ");
}

const SESSION_LABEL_MARKER = " · N4 ";

/**
 * The client label of a device's upstream sessions. Revoking the device finds them by it, and
 * clients use it to tell N4 devices from other paired clients.
 */
export const n4SessionLabel = (name: string, fingerprint: string) =>
  `${name}${SESSION_LABEL_MARKER}${fingerprint}`;

export function parseN4SessionLabel(
  label: string | undefined,
): { readonly name: string; readonly fingerprint: string } | undefined {
  const at = label?.lastIndexOf(SESSION_LABEL_MARKER) ?? -1;
  if (!label || at < 0) return undefined;
  return { name: label.slice(0, at), fingerprint: label.slice(at + SESSION_LABEL_MARKER.length) };
}

export interface PairingRequest {
  readonly name: string;
  /** X448 static key, hex. */
  readonly publicKey: string;
}

export interface PairingResponse {
  readonly deviceId: string;
  readonly serverName: string;
  readonly serverPublicKey: string;
  readonly psk: string;
  readonly directoryKey: string;
  /** One-time upstream pairing credential, redeemed through the tunnel for a session. */
  readonly credential: string;
}

export const encodeJson = (value: unknown): Uint8Array => encoder.encode(JSON.stringify(value));
export const decodeJson = (bytes: Uint8Array): unknown =>
  JSON.parse(new TextDecoder().decode(bytes));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const isHex = (value: unknown, bytes: number): value is string =>
  typeof value === "string" && value.length === bytes * 2 && /^[0-9a-f]+$/.test(value);

export function parsePairingRequest(value: unknown): PairingRequest | undefined {
  if (!isRecord(value) || typeof value.name !== "string" || !isHex(value.publicKey, 56)) {
    return undefined;
  }
  const name = value.name.trim().slice(0, 64);
  return name ? { name, publicKey: value.publicKey } : undefined;
}

export function parsePairingResponse(value: unknown): PairingResponse | undefined {
  if (
    !isRecord(value) ||
    typeof value.deviceId !== "string" ||
    typeof value.serverName !== "string" ||
    typeof value.credential !== "string" ||
    !isHex(value.serverPublicKey, 56) ||
    !isHex(value.psk, 32) ||
    !isHex(value.directoryKey, 32)
  ) {
    return undefined;
  }
  return {
    deviceId: value.deviceId,
    serverName: value.serverName,
    serverPublicKey: value.serverPublicKey,
    psk: value.psk,
    directoryKey: value.directoryKey,
    credential: value.credential,
  };
}

export { bytesToHex, hexToBytes };
