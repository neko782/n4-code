// @effect-diagnostics globalFetch:off globalTimers:off - Plain runtime shared with React Native and the n4-meet Worker.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { bytesToHex, concatBytes, hexToBytes, randomBytes } from "@noble/hashes/utils.js";

import type { DiscoverySecret } from "./discovery.ts";
import type { LocateGateway } from "./remote.ts";

/**
 * n4-meet records. Writing a record takes a token only holders of the subject's secret can
 * derive; the record id is the token's hash, so the directory checks writes without accounts.
 * The URLs inside are sealed with another key from the same secret, so the directory never
 * learns them.
 */
const ID_LEN = 16;
const TOKEN_LEN = 32;
const NONCE_LEN = 12;
const HEADER_LEN = TOKEN_LEN + 8 + 4;
export const MEET_MAX_BLOB = 1024;
export const MEET_MAX_BODY = HEADER_LEN + MEET_MAX_BLOB;
export const MEET_MAX_TTL_SECONDS = 31 * 24 * 60 * 60;
/**
 * How far a write's `seq` (a millisecond clock) may run ahead of the directory's clock. Anyone
 * holding the secret can write, so this bounds how long a write with a huge `seq` can block the
 * server's own writes.
 */
export const MEET_MAX_SEQ_SKEW_MS = 60 * 60 * 1000;

const derive = (subject: DiscoverySecret, info: string, length: number) =>
  hkdf(blake2b, subject.secret, undefined, new TextEncoder().encode(info), length);

const writeToken = (subject: DiscoverySecret) => derive(subject, "n4-meet write", TOKEN_LEN);

export const meetIdForToken = (token: Uint8Array): string =>
  bytesToHex(blake2b(token, { dkLen: ID_LEN }));

export const meetId = (subject: DiscoverySecret): string => meetIdForToken(writeToken(subject));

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

const blobCipher = (subject: DiscoverySecret, id: string, seq: number, nonce: Uint8Array) =>
  chacha20poly1305(
    derive(subject, "n4-meet blob", 32),
    nonce,
    concatBytes(hexToBytes(id), u64(seq)),
  );

/**
 * A write body: `token ‖ seq (u64) ‖ ttl seconds (u32) ‖ blob`. `seq` must grow on every write
 * (a millisecond clock does); a `ttl` of zero withdraws the record.
 */
export function encodeMeetAnnounce(input: {
  readonly subject: DiscoverySecret;
  readonly urls: ReadonlyArray<string>;
  readonly seq: number;
  readonly ttlSeconds: number;
}): { readonly id: string; readonly body: Uint8Array } {
  const token = writeToken(input.subject);
  const id = meetIdForToken(token);
  const nonce = randomBytes(NONCE_LEN);
  const plaintext = new TextEncoder().encode(JSON.stringify({ urls: input.urls }));
  const blob =
    input.ttlSeconds === 0
      ? new Uint8Array()
      : concatBytes(nonce, blobCipher(input.subject, id, input.seq, nonce).encrypt(plaintext));
  return { id, body: concatBytes(token, u64(input.seq), u32(input.ttlSeconds), blob) };
}

export interface MeetAnnounce {
  readonly seq: number;
  readonly ttlSeconds: number;
  readonly blob: Uint8Array;
}

/** What the directory checks before storing: the token hashes to `id`. */
export function verifyMeetAnnounce(id: string, body: Uint8Array): MeetAnnounce | undefined {
  if (!/^[0-9a-f]{32}$/.test(id) || body.length < HEADER_LEN) return undefined;
  const blob = body.subarray(HEADER_LEN);
  if (blob.length > MEET_MAX_BLOB) return undefined;
  if (meetIdForToken(body.subarray(0, TOKEN_LEN)) !== id) return undefined;
  const view = new DataView(body.buffer, body.byteOffset);
  const seq = Number(view.getBigUint64(TOKEN_LEN));
  const ttlSeconds = view.getUint32(TOKEN_LEN + 8);
  if (!Number.isSafeInteger(seq) || ttlSeconds > MEET_MAX_TTL_SECONDS) return undefined;
  if ((ttlSeconds === 0) !== (blob.length === 0)) return undefined;
  return { seq, ttlSeconds, blob };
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

/** The `seq` in a 409 body or a lookup answer, when it holds one. */
const leadingSeq = (bytes: Uint8Array): number | undefined => {
  if (bytes.length < 8) return undefined;
  const seq = Number(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(0));
  return Number.isSafeInteger(seq) ? seq : undefined;
};

export type MeetAnnounceResult =
  | { readonly stored: true }
  /**
   * The directory refused the `seq`: it holds an equal or newer one, or ours is too far ahead of
   * its clock. `currentSeq` is what it holds (0 for nothing), when it said.
   */
  | { readonly stored: false; readonly currentSeq: number | undefined };

/**
 * Publishes or, with no URLs, withdraws the record for `subject`. A refused `seq` (409) comes
 * back as `stored: false`; any other failure throws.
 */
export async function meetAnnounce(
  meetUrl: string,
  input: {
    readonly subject: DiscoverySecret;
    readonly urls: ReadonlyArray<string>;
    readonly seq: number;
    readonly ttlSeconds: number;
  },
): Promise<MeetAnnounceResult> {
  const ttlSeconds = input.urls.length === 0 ? 0 : input.ttlSeconds;
  const { id, body } = encodeMeetAnnounce({ ...input, ttlSeconds });
  const url = recordUrl(meetUrl, id);
  const response = await fetch(url, {
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body: body.slice(),
  });
  if (response.ok) return { stored: true };
  if (response.status !== 409) throw new Error(`n4-meet answered ${response.status}`);
  let currentSeq = leadingSeq(new Uint8Array(await response.arrayBuffer()));
  if (currentSeq === undefined) {
    // A directory that doesn't say what it holds: read the live record's seq instead.
    const lookup = await fetch(url).catch(() => undefined);
    if (lookup?.ok) currentSeq = leadingSeq(new Uint8Array(await lookup.arrayBuffer()));
  }
  return { stored: false, currentSeq };
}

/** A 409 body: the `seq` the directory holds for the id, 0 when none. */
export const encodeMeetConflict = (currentSeq: number): Uint8Array => u64(currentSeq);
