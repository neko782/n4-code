// @effect-diagnostics globalFetch:off globalTimers:off - Plain runtime shared with React Native and the n4-meet Worker.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed448 } from "@noble/curves/ed448.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { bytesToHex, concatBytes, hexToBytes, randomBytes } from "@noble/hashes/utils.js";

import type { DiscoverySecret } from "./discovery.ts";
import type { LocateGateway } from "./remote.ts";

/**
 * n4-meet records. A record lives under a self-certifying id, the hash of an Ed448 key that only
 * holders of the subject's secret can derive, so the directory checks writes without accounts and
 * never learns the hostname inside the sealed blob.
 */
const ID_LEN = 16;
const PUBLIC_KEY_LEN = 57;
const SIGNATURE_LEN = 114;
const NONCE_LEN = 12;
const HEADER_LEN = PUBLIC_KEY_LEN + SIGNATURE_LEN + 8 + 4;
export const MEET_MAX_BLOB = 1024;
export const MEET_MAX_TTL_SECONDS = 31 * 24 * 60 * 60;
const SIGNING_DOMAIN = new TextEncoder().encode("n4-meet v1 announce");

const derive = (subject: DiscoverySecret, purpose: string, length: number) =>
  hkdf(
    blake2b,
    subject.secret,
    undefined,
    new TextEncoder().encode(`n4code meet ${subject.kind} ${purpose}`),
    length,
  );

export const meetIdForKey = (publicKey: Uint8Array): string =>
  bytesToHex(blake2b(publicKey, { dkLen: ID_LEN }));

function signingKeys(subject: DiscoverySecret) {
  const secretKey = derive(subject, "sign", PUBLIC_KEY_LEN);
  const publicKey = ed448.getPublicKey(secretKey);
  return { secretKey, publicKey, id: meetIdForKey(publicKey) };
}

export const meetId = (subject: DiscoverySecret): string => signingKeys(subject).id;

const u64 = (value: number) => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
  return bytes;
};
const u32 = (value: number) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
};

const signedMessage = (id: string, seq: Uint8Array, ttl: Uint8Array, blob: Uint8Array) =>
  concatBytes(SIGNING_DOMAIN, hexToBytes(id), seq, ttl, blob);

const blobCipher = (subject: DiscoverySecret, id: string, seq: number, nonce: Uint8Array) =>
  chacha20poly1305(derive(subject, "blob", 32), nonce, concatBytes(hexToBytes(id), u64(seq)));

/**
 * A signed announce body. `seq` must grow on every write (a millisecond clock does); a `ttl` of
 * zero withdraws the record.
 */
export function encodeMeetAnnounce(input: {
  readonly subject: DiscoverySecret;
  readonly urls: ReadonlyArray<string>;
  readonly seq: number;
  readonly ttlSeconds: number;
}): { readonly id: string; readonly body: Uint8Array } {
  const keys = signingKeys(input.subject);
  const nonce = randomBytes(NONCE_LEN);
  const plaintext = new TextEncoder().encode(JSON.stringify({ urls: input.urls }));
  const blob =
    input.ttlSeconds === 0
      ? new Uint8Array()
      : concatBytes(nonce, blobCipher(input.subject, keys.id, input.seq, nonce).encrypt(plaintext));
  const seq = u64(input.seq);
  const ttl = u32(input.ttlSeconds);
  const signature = ed448.sign(signedMessage(keys.id, seq, ttl, blob), keys.secretKey);
  return { id: keys.id, body: concatBytes(keys.publicKey, signature, seq, ttl, blob) };
}

export interface MeetAnnounce {
  readonly seq: number;
  readonly ttlSeconds: number;
  readonly blob: Uint8Array;
}

/** What the directory checks before storing: the key hashes to `id` and signed this body. */
export function verifyMeetAnnounce(id: string, body: Uint8Array): MeetAnnounce | undefined {
  if (!/^[0-9a-f]{32}$/.test(id) || body.length < HEADER_LEN) return undefined;
  const blob = body.subarray(HEADER_LEN);
  if (blob.length > MEET_MAX_BLOB) return undefined;
  const publicKey = body.subarray(0, PUBLIC_KEY_LEN);
  if (meetIdForKey(publicKey) !== id) return undefined;
  const signature = body.subarray(PUBLIC_KEY_LEN, PUBLIC_KEY_LEN + SIGNATURE_LEN);
  const seqBytes = body.subarray(PUBLIC_KEY_LEN + SIGNATURE_LEN, HEADER_LEN - 4);
  const ttlBytes = body.subarray(HEADER_LEN - 4, HEADER_LEN);
  const view = new DataView(body.buffer, body.byteOffset);
  const seq = Number(view.getBigUint64(PUBLIC_KEY_LEN + SIGNATURE_LEN));
  const ttlSeconds = view.getUint32(HEADER_LEN - 4);
  if (!Number.isSafeInteger(seq) || ttlSeconds > MEET_MAX_TTL_SECONDS) return undefined;
  if ((ttlSeconds === 0) !== (blob.length === 0)) return undefined;
  try {
    const valid = ed448.verify(signature, signedMessage(id, seqBytes, ttlBytes, blob), publicKey);
    return valid ? { seq, ttlSeconds, blob } : undefined;
  } catch {
    return undefined;
  }
}

/** Runs a few verifies of a fixed signature so later ones skip the JIT's first-call cost. */
export function warmMeetVerifier(rounds = 10): void {
  const secretKey = new Uint8Array(PUBLIC_KEY_LEN).fill(7);
  const publicKey = ed448.getPublicKey(secretKey);
  const message = new Uint8Array(64);
  const signature = ed448.sign(message, secretKey);
  for (let round = 0; round < rounds; round += 1) ed448.verify(signature, message, publicKey);
}

/** The directory's answer to a lookup: the stored `seq` and blob. */
export const encodeMeetRecord = (seq: number, blob: Uint8Array): Uint8Array =>
  concatBytes(u64(seq), blob);

/** The URLs in a record, or an empty list for one this secret did not seal. */
export function openMeetRecord(
  subject: DiscoverySecret,
  record: Uint8Array,
): ReadonlyArray<string> {
  if (record.length < 8 + NONCE_LEN + 16) return [];
  const seq = Number(new DataView(record.buffer, record.byteOffset).getBigUint64(0));
  const nonce = record.subarray(8, 8 + NONCE_LEN);
  try {
    const plaintext = blobCipher(subject, meetId(subject), seq, nonce).decrypt(
      record.subarray(8 + NONCE_LEN),
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    if (typeof parsed !== "object" || parsed === null || !("urls" in parsed)) return [];
    const urls = parsed.urls;
    return Array.isArray(urls)
      ? urls.filter((url): url is string => typeof url === "string" && /^wss?:\/\//.test(url))
      : [];
  } catch {
    return [];
  }
}

const recordUrl = (meetUrl: string, id: string) => `${meetUrl.replace(/\/+$/, "")}/v1/${id}`;

/** Gateway URLs the directory holds for `subject`; empty when there is none or it is down. */
export async function meetLookup(
  meetUrl: string,
  subject: DiscoverySecret,
  signal?: AbortSignal,
): Promise<ReadonlyArray<string>> {
  try {
    const response = await fetch(recordUrl(meetUrl, meetId(subject)), signal ? { signal } : {});
    if (!response.ok) return [];
    return openMeetRecord(subject, new Uint8Array(await response.arrayBuffer()));
  } catch {
    return [];
  }
}

const LOOKUP_TIMEOUT_MS = 8000;

/** A gateway locator backed by the directory, or none when no directory is configured. */
export function meetLocator(meetUrl: string): LocateGateway | undefined {
  if (meetUrl.trim() === "") return undefined;
  return async (subject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
    try {
      return await meetLookup(meetUrl.trim(), subject, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Publishes or, with no URLs, withdraws the record for `subject`. */
export async function meetAnnounce(
  meetUrl: string,
  input: {
    readonly subject: DiscoverySecret;
    readonly urls: ReadonlyArray<string>;
    readonly seq: number;
    readonly ttlSeconds: number;
  },
): Promise<void> {
  const ttlSeconds = input.urls.length === 0 ? 0 : input.ttlSeconds;
  const { id, body } = encodeMeetAnnounce({ ...input, ttlSeconds });
  const response = await fetch(recordUrl(meetUrl, id), {
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body: body.slice(),
  });
  if (!response.ok && response.status !== 409) {
    throw new Error(`n4-meet answered ${response.status}`);
  }
}
