/*
 * See n4tls.h. The policy below mirrors packages/n4-tls/src/config.ts; the group and suite
 * names come from there at runtime, the flags are fixed here and checked by the shared tests.
 */
#include "n4tls.h"

#include <limits.h>
#include <stdio.h>
#include <string.h>

#include <openssl/crypto.h>
#include <openssl/err.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>

struct n4tls {
  SSL_CTX *ctx;
  SSL *ssl;
  BIO *in;  /* ciphertext from the peer, owned by ssl */
  BIO *out; /* ciphertext for the peer, owned by ssl */
  int is_server;
  int done;
  int failed; /* a fatal error or shutdown: no more exports */
  n4tls_psk_lookup lookup;
  void *user;
  unsigned char identity[N4TLS_MAX_IDENTITY];
  size_t identity_len;
  unsigned char psk[N4TLS_MAX_PSK];
  size_t psk_len;
  char group[64]; /* what n4tls_handshake insists was negotiated */
  char suite[64];
  char error[256];
};

static void set_error(n4tls *tls, const char *fallback) {
  unsigned long code = ERR_peek_last_error();
  if (code != 0) {
    ERR_error_string_n(code, tls->error, sizeof tls->error);
  } else {
    snprintf(tls->error, sizeof tls->error, "%s", fallback);
  }
  ERR_clear_error();
}

static const SSL_CIPHER *configured_cipher(SSL *ssl, const char *name) {
  STACK_OF(SSL_CIPHER) *ciphers = SSL_get_ciphers(ssl);
  for (int i = 0; i < sk_SSL_CIPHER_num(ciphers); i++) {
    const SSL_CIPHER *cipher = sk_SSL_CIPHER_value(ciphers, i);
    const char *standard = SSL_CIPHER_standard_name(cipher);
    if (standard != NULL && strcmp(standard, name) == 0) return cipher;
  }
  return NULL;
}

/* An external PSK is handed to OpenSSL as a TLS 1.3 session holding it as the master key. */
static SSL_SESSION *psk_session(n4tls *tls, const SSL_CIPHER *cipher) {
  SSL_SESSION *session = SSL_SESSION_new();
  if (session == NULL || !SSL_SESSION_set1_master_key(session, tls->psk, tls->psk_len) ||
      !SSL_SESSION_set_cipher(session, cipher) ||
      !SSL_SESSION_set_protocol_version(session, TLS1_3_VERSION)) {
    SSL_SESSION_free(session);
    return NULL;
  }
  return session;
}

static int use_psk(SSL *ssl, const EVP_MD *md, const unsigned char **id, size_t *id_len,
                   SSL_SESSION **session) {
  n4tls *tls = SSL_get_app_data(ssl);
  *session = NULL;
  if (tls == NULL) return 0;
  const SSL_CIPHER *cipher = configured_cipher(ssl, tls->suite);
  if (cipher == NULL) return 0;
  if (md != NULL && SSL_CIPHER_get_handshake_digest(cipher) != md) return 0;
  *session = psk_session(tls, cipher);
  if (*session == NULL) return 0;
  *id = tls->identity;
  *id_len = tls->identity_len;
  return 1;
}

static int find_psk(SSL *ssl, const unsigned char *identity, size_t identity_len,
                    SSL_SESSION **session) {
  n4tls *tls = SSL_get_app_data(ssl);
  *session = NULL;
  if (tls == NULL || identity_len == 0 || identity_len > N4TLS_MAX_IDENTITY) return 0;
  const SSL_CIPHER *cipher = configured_cipher(ssl, tls->suite);
  if (cipher == NULL) return 0;
  size_t psk_len = tls->lookup(tls->user, identity, identity_len, tls->psk, sizeof tls->psk);
  /* An unknown id gets a random key, so its binder fails exactly like a wrong PSK's: the alert
   * never tells a prober which ids are paired. */
  if (psk_len != N4TLS_SERVER_PSK_LEN) {
    if (RAND_bytes(tls->psk, N4TLS_SERVER_PSK_LEN) != 1) return 0;
    psk_len = N4TLS_SERVER_PSK_LEN;
  }
  tls->psk_len = psk_len;
  *session = psk_session(tls, cipher);
  OPENSSL_cleanse(tls->psk, sizeof tls->psk);
  tls->psk_len = 0;
  if (*session == NULL) return 0;
  memcpy(tls->identity, identity, identity_len);
  tls->identity_len = identity_len;
  return 1;
}

static n4tls *create(int is_server, const char *group, const char *ciphersuite) {
  if (group == NULL || ciphersuite == NULL || strlen(group) >= sizeof ((n4tls *)0)->group ||
      strlen(ciphersuite) >= sizeof ((n4tls *)0)->suite) {
    return NULL;
  }
  if (!OPENSSL_init_ssl(OPENSSL_INIT_NO_LOAD_CONFIG, NULL)) return NULL;
  n4tls *tls = OPENSSL_zalloc(sizeof *tls);
  if (tls == NULL) return NULL;
  tls->is_server = is_server;
  snprintf(tls->group, sizeof tls->group, "%s", group);
  snprintf(tls->suite, sizeof tls->suite, "%s", ciphersuite);

  SSL_CTX *ctx = SSL_CTX_new(is_server ? TLS_server_method() : TLS_client_method());
  tls->ctx = ctx;
  if (ctx == NULL || !SSL_CTX_set_min_proto_version(ctx, TLS1_3_VERSION) ||
      !SSL_CTX_set_max_proto_version(ctx, TLS1_3_VERSION) ||
      !SSL_CTX_set1_groups_list(ctx, group) || !SSL_CTX_set_ciphersuites(ctx, ciphersuite)) {
    n4tls_free(tls);
    ERR_clear_error();
    return NULL;
  }
  /* No tickets, no session cache, no resumption, no 0-RTT, and never psk_ke. */
  SSL_CTX_set_options(ctx, SSL_OP_NO_TICKET);
  SSL_CTX_clear_options(ctx, SSL_OP_ALLOW_NO_DHE_KEX);
  SSL_CTX_set_session_cache_mode(ctx, SSL_SESS_CACHE_OFF);
  SSL_CTX_set_max_early_data(ctx, 0);
  SSL_CTX_set_recv_max_early_data(ctx, 0);
  if (is_server) {
    SSL_CTX_set_num_tickets(ctx, 0);
    SSL_CTX_set_psk_find_session_callback(ctx, find_psk);
  } else {
    /* The PSK is the only authentication: any certificate fails against an empty trust store. */
    SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
    SSL_CTX_set_psk_use_session_callback(ctx, use_psk);
  }

  tls->ssl = SSL_new(ctx);
  tls->in = BIO_new(BIO_s_mem());
  tls->out = BIO_new(BIO_s_mem());
  if (tls->ssl == NULL || tls->in == NULL || tls->out == NULL) {
    BIO_free(tls->in);
    BIO_free(tls->out);
    tls->in = tls->out = NULL;
    n4tls_free(tls);
    ERR_clear_error();
    return NULL;
  }
  BIO_set_mem_eof_return(tls->in, -1);
  BIO_set_mem_eof_return(tls->out, -1);
  SSL_set_bio(tls->ssl, tls->in, tls->out);
  SSL_set_app_data(tls->ssl, tls);
  if (is_server) {
    SSL_set_accept_state(tls->ssl);
  } else {
    SSL_set_connect_state(tls->ssl);
  }
  return tls;
}

n4tls *n4tls_client_new(const char *group, const char *ciphersuite, const unsigned char *identity,
                        size_t identity_len, const unsigned char *psk, size_t psk_len) {
  if (identity == NULL || identity_len == 0 || identity_len > N4TLS_MAX_IDENTITY || psk == NULL ||
      psk_len == 0 || psk_len > N4TLS_MAX_PSK) {
    return NULL;
  }
  n4tls *tls = create(0, group, ciphersuite);
  if (tls == NULL) return NULL;
  memcpy(tls->identity, identity, identity_len);
  tls->identity_len = identity_len;
  memcpy(tls->psk, psk, psk_len);
  tls->psk_len = psk_len;
  return tls;
}

n4tls *n4tls_server_new(const char *group, const char *ciphersuite, n4tls_psk_lookup lookup,
                        void *user) {
  if (lookup == NULL) return NULL;
  n4tls *tls = create(1, group, ciphersuite);
  if (tls == NULL) return NULL;
  tls->lookup = lookup;
  tls->user = user;
  return tls;
}

void n4tls_free(n4tls *tls) {
  if (tls == NULL) return;
  SSL_free(tls->ssl);
  SSL_CTX_free(tls->ctx);
  OPENSSL_clear_free(tls, sizeof *tls);
}

int n4tls_feed(n4tls *tls, const unsigned char *data, size_t len) {
  if (len == 0) return 0;
  if (len > INT_MAX || BIO_write(tls->in, data, (int)len) != (int)len) {
    set_error(tls, "feed failed");
    return N4TLS_ERROR;
  }
  return 0;
}

static int failed(n4tls *tls, int result, const char *fallback) {
  int code = SSL_get_error(tls->ssl, result);
  if (code == SSL_ERROR_WANT_READ) {
    ERR_clear_error();
    return N4TLS_WANT_INPUT;
  }
  if (code == SSL_ERROR_ZERO_RETURN) {
    ERR_clear_error();
    return N4TLS_CLOSED;
  }
  tls->failed = 1;
  set_error(tls, fallback);
  return N4TLS_ERROR;
}

int n4tls_handshake(n4tls *tls) {
  if (tls->done) return N4TLS_DONE;
  ERR_clear_error();
  int result = SSL_do_handshake(tls->ssl);
  if (result != 1) return failed(tls, result, "handshake failed");
  /* Belt and braces: the session must rest on the external PSK, never on a certificate, and on
   * the configured group and suite. psk_ke has no group, so it fails here too. */
  if (!SSL_session_reused(tls->ssl) || SSL_get0_peer_certificate(tls->ssl) != NULL) {
    snprintf(tls->error, sizeof tls->error, "handshake did not use the PSK");
    return N4TLS_ERROR;
  }
  const char *group = SSL_get0_group_name(tls->ssl);
  const SSL_CIPHER *cipher = SSL_get_current_cipher(tls->ssl);
  const char *suite = cipher != NULL ? SSL_CIPHER_standard_name(cipher) : NULL;
  if (group == NULL || strcmp(group, tls->group) != 0 || suite == NULL ||
      strcmp(suite, tls->suite) != 0) {
    snprintf(tls->error, sizeof tls->error, "negotiated %s with %s, not the configured policy",
             group != NULL ? group : "no group", suite != NULL ? suite : "no suite");
    return N4TLS_ERROR;
  }
  tls->done = 1;
  OPENSSL_cleanse(tls->psk, sizeof tls->psk);
  tls->psk_len = 0;
  return N4TLS_DONE;
}

int n4tls_read(n4tls *tls, unsigned char *out, size_t cap) {
  if (!tls->done) return N4TLS_ERROR;
  ERR_clear_error();
  int result = SSL_read(tls->ssl, out, cap > INT_MAX ? INT_MAX : (int)cap);
  return result > 0 ? result : failed(tls, result, "read failed");
}

int n4tls_write(n4tls *tls, const unsigned char *data, size_t len) {
  if (!tls->done || len > INT_MAX) return N4TLS_ERROR;
  if (len == 0) return 0;
  ERR_clear_error();
  int result = SSL_write(tls->ssl, data, (int)len);
  if (result != (int)len) {
    set_error(tls, "write failed");
    return N4TLS_ERROR;
  }
  return 0;
}

int n4tls_shutdown(n4tls *tls) {
  tls->failed = 1;
  ERR_clear_error();
  return SSL_shutdown(tls->ssl) >= 0 ? 0 : N4TLS_ERROR;
}

size_t n4tls_pending_output(n4tls *tls) { return BIO_ctrl_pending(tls->out); }

size_t n4tls_take_output(n4tls *tls, unsigned char *out, size_t cap) {
  int result = BIO_read(tls->out, out, cap > INT_MAX ? INT_MAX : (int)cap);
  return result > 0 ? (size_t)result : 0;
}

const char *n4tls_group(n4tls *tls) {
  const char *name = tls->done ? SSL_get0_group_name(tls->ssl) : NULL;
  return name != NULL ? name : "";
}

const char *n4tls_cipher(n4tls *tls) {
  const SSL_CIPHER *cipher = tls->done ? SSL_get_current_cipher(tls->ssl) : NULL;
  const char *name = cipher != NULL ? SSL_CIPHER_standard_name(cipher) : NULL;
  return name != NULL ? name : "";
}

size_t n4tls_peer_identity(n4tls *tls, unsigned char *out, size_t cap) {
  if (!tls->done || !tls->is_server || cap < tls->identity_len) return 0;
  memcpy(out, tls->identity, tls->identity_len);
  return tls->identity_len;
}

/* Labels are printable ASCII, as the bindings check, so every backend hashes the same bytes. */
static int printable(const char *text, size_t len) {
  for (size_t i = 0; i < len; i++) {
    if ((unsigned char)text[i] < 0x20 || (unsigned char)text[i] > 0x7e) return 0;
  }
  return 1;
}

int n4tls_export(n4tls *tls, const char *label, size_t label_len, unsigned char *out, size_t len) {
  if (!tls->done || tls->failed || label == NULL || label_len == 0 ||
      label_len > N4TLS_MAX_EXPORT_LABEL || !printable(label, label_len) || out == NULL ||
      len == 0 || len > N4TLS_MAX_EXPORT) {
    snprintf(tls->error, sizeof tls->error, "export unavailable");
    return N4TLS_ERROR;
  }
  ERR_clear_error();
  /* use_context 0: TLS 1.3 then derives with an empty context, as node:tls does without one. */
  if (SSL_export_keying_material(tls->ssl, out, len, label, label_len, NULL, 0, 0) != 1) {
    set_error(tls, "export failed");
    return N4TLS_ERROR;
  }
  return 0;
}

const char *n4tls_openssl_version(void) { return OpenSSL_version(OPENSSL_VERSION); }

const char *n4tls_last_error(n4tls *tls) { return tls->error; }

void n4tls_cleanse(void *data, size_t len) {
  if (data != NULL) OPENSSL_cleanse(data, len);
}
