import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";

/** UDP port the gateway answers LAN discovery on. */
export const N4_DISCOVERY_PORT = 3775;
// Version 2: a request carries the asker's nonce and a reply only opens for that request.
const MAGIC = new TextEncoder().encode("N4D2");
const LOOKUP_LEN = 16;
/** The asker's random nonce, bound into the reply so an old reply can't answer a new request. */
export const DISCOVERY_NONCE_LEN = 16;
const NONCE_LEN = 12;
const REQUEST_LEN = MAGIC.length + LOOKUP_LEN + DISCOVERY_NONCE_LEN;
const REPLY_LEN = MAGIC.length + NONCE_LEN + 2 + 16;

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

/** The reply's associated data: which secret it answers and which request it answers. */
const replyCipher = (subject: DiscoverySecret, nonce: Uint8Array, requestNonce: Uint8Array) => {
  const associated = new Uint8Array(LOOKUP_LEN + DISCOVERY_NONCE_LEN);
  associated.set(derive(subject, "lookup", LOOKUP_LEN));
  associated.set(requestNonce, LOOKUP_LEN);
  return chacha20poly1305(derive(subject, "reply", 32), nonce, associated);
};

const startsWithMagic = (bytes: Uint8Array) => MAGIC.every((byte, index) => bytes[index] === byte);

/** A lookup for `subject`; `requestNonce` must be fresh and random for each lookup. */
export function encodeDiscoveryRequest(
  subject: DiscoverySecret,
  requestNonce: Uint8Array,
): Uint8Array {
  if (requestNonce.length !== DISCOVERY_NONCE_LEN) throw new RangeError("bad discovery nonce");
  const request = new Uint8Array(REQUEST_LEN);
  request.set(MAGIC);
  request.set(derive(subject, "lookup", LOOKUP_LEN), MAGIC.length);
  request.set(requestNonce, MAGIC.length + LOOKUP_LEN);
  return request;
}

export interface DiscoveryRequest {
  readonly lookupId: string;
  readonly requestNonce: Uint8Array;
}

/** What a request names, or undefined for anything else on the port. */
export function parseDiscoveryRequest(bytes: Uint8Array): DiscoveryRequest | undefined {
  if (bytes.length !== REQUEST_LEN || !startsWithMagic(bytes)) return undefined;
  return {
    lookupId: bytesToHex(bytes.subarray(MAGIC.length, MAGIC.length + LOOKUP_LEN)),
    requestNonce: bytes.slice(MAGIC.length + LOOKUP_LEN),
  };
}

export function encodeDiscoveryReply(
  subject: DiscoverySecret,
  requestNonce: Uint8Array,
  gatewayPort: number,
): Uint8Array {
  const nonce = randomBytes(NONCE_LEN);
  const port = new Uint8Array([gatewayPort >>> 8, gatewayPort & 0xff]);
  const sealed = replyCipher(subject, nonce, requestNonce).encrypt(port);
  const reply = new Uint8Array(REPLY_LEN);
  reply.set(MAGIC);
  reply.set(nonce, MAGIC.length);
  reply.set(sealed, MAGIC.length + NONCE_LEN);
  return reply;
}

/**
 * The gateway port from an authentic reply to the request sent with `requestNonce`, or undefined
 * for a forged, unrelated or replayed one.
 */
export function parseDiscoveryReply(
  subject: DiscoverySecret,
  requestNonce: Uint8Array,
  bytes: Uint8Array,
): number | undefined {
  if (bytes.length !== REPLY_LEN || !startsWithMagic(bytes)) return undefined;
  if (requestNonce.length !== DISCOVERY_NONCE_LEN) return undefined;
  const nonce = bytes.subarray(MAGIC.length, MAGIC.length + NONCE_LEN);
  try {
    const port = replyCipher(subject, nonce, requestNonce).decrypt(
      bytes.subarray(MAGIC.length + NONCE_LEN),
    );
    return (port[0]! << 8) | port[1]! || undefined;
  } catch {
    return undefined;
  }
}
