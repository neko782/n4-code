/*
 * A TLS 1.3 external-PSK connection driven through memory buffers. This file only calls
 * OpenSSL's SSL API: it holds no crypto of its own. The caller moves ciphertext between
 * n4tls_feed/n4tls_take_output and its carrier, and plaintext through n4tls_read/n4tls_write.
 */
#ifndef N4TLS_H
#define N4TLS_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct n4tls n4tls;

/* Copies the PSK for `identity` into `psk_out` and returns its length, or 0 for an unknown one. */
typedef size_t (*n4tls_psk_lookup)(void *user, const unsigned char *identity, size_t identity_len,
                                   unsigned char *psk_out, size_t psk_out_cap);

#define N4TLS_MAX_PSK 64
#define N4TLS_MAX_IDENTITY 128
/* A server's lookup must return exactly this many bytes; anything else counts as unknown. */
#define N4TLS_SERVER_PSK_LEN 32

/* Results of n4tls_handshake and n4tls_read. */
#define N4TLS_WANT_INPUT 0
#define N4TLS_DONE 1
#define N4TLS_ERROR (-1)
#define N4TLS_CLOSED (-2)

/* NULL on bad arguments or when OpenSSL rejects the group or suite. */
n4tls *n4tls_client_new(const char *group, const char *ciphersuite, const unsigned char *identity,
                        size_t identity_len, const unsigned char *psk, size_t psk_len);
n4tls *n4tls_server_new(const char *group, const char *ciphersuite, n4tls_psk_lookup lookup,
                        void *user);
void n4tls_free(n4tls *tls);

/* Ciphertext from the peer. Returns 0, or N4TLS_ERROR. */
int n4tls_feed(n4tls *tls, const unsigned char *data, size_t len);
/* N4TLS_DONE once the handshake completed with the external PSK and no certificate. */
int n4tls_handshake(n4tls *tls);
/* Plaintext bytes (> 0), N4TLS_WANT_INPUT, N4TLS_CLOSED on close_notify, or N4TLS_ERROR. */
int n4tls_read(n4tls *tls, unsigned char *out, size_t cap);
/* Encrypts all of `data` into the output buffer. Returns 0, or N4TLS_ERROR. */
int n4tls_write(n4tls *tls, const unsigned char *data, size_t len);
/* Sends close_notify. */
int n4tls_shutdown(n4tls *tls);

size_t n4tls_pending_output(n4tls *tls);
/* Moves up to `cap` bytes of ciphertext for the peer into `out`; returns how many. */
size_t n4tls_take_output(n4tls *tls, unsigned char *out, size_t cap);

/* After the handshake: the IANA names OpenSSL negotiated, and on a server the client's identity. */
const char *n4tls_group(n4tls *tls);
const char *n4tls_cipher(n4tls *tls);
size_t n4tls_peer_identity(n4tls *tls, unsigned char *out, size_t cap);

#define N4TLS_MAX_EXPORT 64
#define N4TLS_MAX_EXPORT_LABEL 64
/* After the handshake: `len` bytes of the RFC 8446 §7.5 exporter for `label`, without a context.
 * Returns 0, or N4TLS_ERROR for a bad label or length or before the handshake completed. */
int n4tls_export(n4tls *tls, const char *label, size_t label_len, unsigned char *out, size_t len);
/* OpenSSL's version string, such as "OpenSSL 3.5.10 27 Jan 2026". */
const char *n4tls_openssl_version(void);
const char *n4tls_last_error(n4tls *tls);
/* Zeroes key material in a way the compiler can't drop (OPENSSL_cleanse), for the wrappers. */
void n4tls_cleanse(void *data, size_t len);

#ifdef __cplusplus
}
#endif

#endif
