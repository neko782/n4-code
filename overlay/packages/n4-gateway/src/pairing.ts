import { blake2b } from "@noble/hashes/blake2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { bytesToHex, concatBytes, hexToBytes } from "@noble/hashes/utils.js";

/** The port the gateway listens on unless configured otherwise. */
export const N4_GATEWAY_DEFAULT_PORT = 4774;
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

/** The pairing connection's TLS PSK identity is the lookup id, so it reveals nothing more. */
export const pairingIdentity = pairingLookupId;

/** The pairing connection's TLS PSK; only a holder of the code completes the handshake. */
export const pairingPsk = (secret: Uint8Array): Uint8Array =>
  derive(secret, "n4code pairing psk", 32);

/**
 * Short label for a paired device, shown next to its name: keyed BLAKE2b of its id under its
 * PSK. Both ends can compute it, it changes when the device is paired again, and it can't be
 * computed or reversed without the PSK.
 */
export function deviceFingerprint(deviceId: string, psk: Uint8Array): string {
  const hex = bytesToHex(
    blake2b(encoder.encode(`n4code device fingerprint ${deviceId}`), { key: psk, dkLen: 8 }),
  );
  return hex.match(/.{4}/g)!.join(" ");
}

/** A device id doubles as its TLS PSK identity. */
export const isDeviceId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);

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

/**
 * Both ends of a pairing connection show a six-digit code, and the server's owner confirms the
 * device shows the same one. The code mixes the connection's TLS exporter with a nonce from each
 * end. The device commits to its nonce before it sees the server's, so a relay that stole the
 * pairing code can't grind its side of either handshake (or its nonce) until the codes match.
 */
export const PAIRING_EXPORTER_LABEL = "EXPERIMENTAL-n4code-pairing";
const PAIRING_EXPORTER_LEN = 32;
export const PAIRING_NONCE_LEN = 32;
const PAIRING_CONFIRMATION_BYTES = 8;

export const pairingCommit = (deviceNonce: Uint8Array): Uint8Array =>
  blake2b(concatBytes(encoder.encode("n4code pairing commit"), deviceNonce), { dkLen: 32 });

/** `482 913`: the first 8 bytes as a big-endian number, mod 10^6. */
export function confirmationCode(bytes: Uint8Array): string {
  if (bytes.length < PAIRING_CONFIRMATION_BYTES) throw new Error("short confirmation input");
  const view = new DataView(bytes.buffer, bytes.byteOffset, PAIRING_CONFIRMATION_BYTES);
  const digits = (view.getBigUint64(0) % 1_000_000n).toString().padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** The code from a connection's exporter and both nonces. */
export const pairingConfirmationCode = (
  exporter: Uint8Array,
  deviceNonce: Uint8Array,
  serverNonce: Uint8Array,
): string => confirmationCode(blake2b(concatBytes(deviceNonce, serverNonce), { key: exporter }));

/** Throws when the connection closed or failed since its handshake. */
export const pairingExporter = (connection: {
  readonly exportKeyingMaterial: (label: string, length: number) => Uint8Array;
}): Uint8Array => connection.exportKeyingMaterial(PAIRING_EXPORTER_LABEL, PAIRING_EXPORTER_LEN);

/** How long the server holds a pairing open for its owner to allow or deny it. */
export const PAIRING_APPROVAL_TIMEOUT_MS = 60_000;

export interface PairingRequest {
  readonly name: string;
}

/** The device's first message: its name and the commitment to its nonce. */
export interface PairingHello extends PairingRequest {
  readonly commit: Uint8Array;
}

/** The server's reply when its owner did not allow the device; nothing was stored. */
export type PairingRefusal = "declined" | "timeout";

export interface PairingResponse {
  /** The device's TLS PSK identity from now on. */
  readonly deviceId: string;
  readonly serverName: string;
  /** The device's long-term TLS PSK, hex. */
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

// Control and format characters could redraw the owner's terminal or reorder the code shown
// beside the name.
const UNSAFE_NAME = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

export function parsePairingHello(value: unknown): PairingHello | undefined {
  if (!isRecord(value) || typeof value.name !== "string" || !isHex(value.commit, 32)) {
    return undefined;
  }
  if (UNSAFE_NAME.test(value.name)) return undefined;
  const name = value.name.trim().slice(0, 64);
  return name ? { name, commit: hexToBytes(value.commit) } : undefined;
}

export const encodePairingHello = (hello: PairingHello) =>
  encodeJson({ name: hello.name, commit: bytesToHex(hello.commit) });

/** `{ nonce }`, the server's nonce and then the device's reveal. */
export const encodePairingNonce = (nonce: Uint8Array) => encodeJson({ nonce: bytesToHex(nonce) });

export function parsePairingNonce(value: unknown): Uint8Array | undefined {
  return isRecord(value) && isHex(value.nonce, PAIRING_NONCE_LEN)
    ? hexToBytes(value.nonce)
    : undefined;
}

/** The device saved the server's reply; only now is the pairing complete. */
export const PAIRING_ACK = { ok: true } as const;

export const isPairingAck = (value: unknown): boolean => isRecord(value) && value.ok === true;

export function parsePairingResponse(value: unknown): PairingResponse | undefined {
  if (
    !isRecord(value) ||
    !isDeviceId(value.deviceId) ||
    typeof value.serverName !== "string" ||
    typeof value.credential !== "string" ||
    !isHex(value.psk, 32) ||
    !isHex(value.directoryKey, 32)
  ) {
    return undefined;
  }
  return {
    deviceId: value.deviceId,
    serverName: value.serverName,
    psk: value.psk,
    directoryKey: value.directoryKey,
    credential: value.credential,
  };
}

export function parsePairingRefusal(value: unknown): PairingRefusal | undefined {
  return isRecord(value) && (value.refused === "declined" || value.refused === "timeout")
    ? value.refused
    : undefined;
}

/** A gateway notice carrying the directory key after it rotated. */
export function parseDirectoryKeyNotice(value: unknown): string | undefined {
  return isRecord(value) && isHex(value.directoryKey, 32) ? value.directoryKey : undefined;
}

export { bytesToHex, hexToBytes };
