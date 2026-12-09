import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";

/** UDP port the gateway answers LAN discovery on. */
export const N4_DISCOVERY_PORT = 3775;
const MAGIC = new TextEncoder().encode("N4D1");
const LOOKUP_LEN = 16;
const NONCE_LEN = 12;

/**
 * What a device asks the LAN about: a pending pairing code, or once paired, the directory key.
 * Each derives an opaque lookup id and a reply key, so only holders of the secret learn anything.
 */
export type DiscoverySecret =
  | { readonly kind: "pairing"; readonly secret: Uint8Array }
  | { readonly kind: "directory"; readonly secret: Uint8Array };

const derive = (subject: DiscoverySecret, purpose: string, length: number) =>
  hkdf(
    blake2b,
    subject.secret,
    undefined,
    new TextEncoder().encode(`n4code lan ${subject.kind} ${purpose}`),
    length,
  );

export const discoveryLookupId = (subject: DiscoverySecret): string =>
  bytesToHex(derive(subject, "lookup", LOOKUP_LEN));

const replyCipher = (subject: DiscoverySecret, nonce: Uint8Array, lookup: Uint8Array) =>
  chacha20poly1305(derive(subject, "reply", 32), nonce, lookup);

const startsWithMagic = (bytes: Uint8Array) => MAGIC.every((byte, index) => bytes[index] === byte);

export function encodeDiscoveryRequest(subject: DiscoverySecret): Uint8Array {
  const request = new Uint8Array(MAGIC.length + LOOKUP_LEN);
  request.set(MAGIC);
  request.set(derive(subject, "lookup", LOOKUP_LEN), MAGIC.length);
  return request;
}

/** The lookup id a request names, or undefined for anything else on the port. */
export function parseDiscoveryRequest(bytes: Uint8Array): string | undefined {
  if (bytes.length !== MAGIC.length + LOOKUP_LEN || !startsWithMagic(bytes)) return undefined;
  return bytesToHex(bytes.subarray(MAGIC.length));
}

export function encodeDiscoveryReply(subject: DiscoverySecret, gatewayPort: number): Uint8Array {
  const nonce = randomBytes(NONCE_LEN);
  const port = new Uint8Array([gatewayPort >>> 8, gatewayPort & 0xff]);
  const sealed = replyCipher(subject, nonce, derive(subject, "lookup", LOOKUP_LEN)).encrypt(port);
  const reply = new Uint8Array(MAGIC.length + NONCE_LEN + sealed.length);
  reply.set(MAGIC);
  reply.set(nonce, MAGIC.length);
  reply.set(sealed, MAGIC.length + NONCE_LEN);
  return reply;
}

/** The gateway port from an authentic reply, or undefined for a forged or unrelated one. */
export function parseDiscoveryReply(
  subject: DiscoverySecret,
  bytes: Uint8Array,
): number | undefined {
  if (bytes.length !== MAGIC.length + NONCE_LEN + 2 + 16 || !startsWithMagic(bytes)) {
    return undefined;
  }
  const nonce = bytes.subarray(MAGIC.length, MAGIC.length + NONCE_LEN);
  try {
    const port = replyCipher(subject, nonce, derive(subject, "lookup", LOOKUP_LEN)).decrypt(
      bytes.subarray(MAGIC.length + NONCE_LEN),
    );
    return (port[0]! << 8) | port[1]! || undefined;
  } catch {
    return undefined;
  }
}
