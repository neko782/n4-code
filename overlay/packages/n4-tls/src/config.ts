/**
 * The TLS policy every backend enforces (reasons in the README). native/n4tls.c takes the group
 * and suite from here and hard-codes the rest: TLS 1.3, psk_dhe_ke, no certificates, tickets or
 * early data. Node binds an external PSK to SHA-256, so ChaCha20-Poly1305 is the strongest suite.
 */
export const N4_TLS = {
  version: "TLSv1.3",
  /** P-384 ECDH combined with ML-KEM-1024: an attacker has to break both. */
  group: "SecP384r1MLKEM1024",
  ciphersuite: "TLS_CHACHA20_POLY1305_SHA256",
} as const;

/** PSK identities are short printable ids, so both backends see the same bytes. */
export const PSK_IDENTITY = /^[A-Za-z0-9_-]{1,128}$/;
export const PSK_LEN = 32;
/** Exporter limits, as native/n4tls.c enforces them (N4TLS_MAX_EXPORT, N4TLS_MAX_EXPORT_LABEL). */
export const EXPORTER_LABEL = /^[\x20-\x7e]{1,64}$/;
export const EXPORTER_MAX_LEN = 64;
