/* Node-API binding for n4tls.c, loaded by Electron. One function per n4tls call; no logic. */
#include <stdlib.h>
#include <string.h>

#include <node_api.h>

#include "../n4tls.h"

typedef struct {
  n4tls *tls;
  napi_env env;
  napi_ref lookup;
  /* Set while an n4tls call runs. The server's lookup calls back into JS, which may free or use
   * this handle: a free then waits for the call to return, and any other call is refused. */
  int in_call;
  int free_pending;
} handle;

/* Marks externals made here, so a foreign external can't be taken for a handle. */
static const napi_type_tag HANDLE_TAG = {0x6e3474736c48616eULL, 0x646c6520763120ULL};

#define CHECK(call)                                                   \
  do {                                                                \
    if ((call) != napi_ok) {                                          \
      throw_once(env, "n4tls: Node-API call failed");                 \
      return NULL;                                                    \
    }                                                                 \
  } while (0)

/* Throws unless an exception is already pending, so the first error is the one JS sees. */
static void throw_once(napi_env env, const char *message) {
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) == napi_ok && !pending) {
    napi_throw_error(env, NULL, message);
  }
}

static void release(handle *h) {
  n4tls_free(h->tls);
  h->tls = NULL;
  h->free_pending = 0;
}

static void finalize(napi_env env, void *data, void *hint) {
  (void)hint;
  handle *h = data;
  release(h);
  if (h->lookup != NULL) napi_delete_reference(env, h->lookup);
  free(h);
}

static napi_value args(napi_env env, napi_callback_info info, size_t want, napi_value *argv) {
  size_t argc = want;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < want) {
    throw_once(env, "n4tls: missing arguments");
    return NULL;
  }
  return argv[0];
}

static handle *get_handle(napi_env env, napi_value value) {
  void *data = NULL;
  bool tagged = false;
  if (napi_check_object_type_tag(env, value, &HANDLE_TAG, &tagged) != napi_ok || !tagged ||
      napi_get_value_external(env, value, &data) != napi_ok || data == NULL) {
    throw_once(env, "n4tls: not a connection");
    return NULL;
  }
  handle *h = data;
  if (h->tls == NULL || h->free_pending) {
    throw_once(env, "n4tls: closed connection");
    return NULL;
  }
  if (h->in_call) {
    throw_once(env, "n4tls: connection busy");
    return NULL;
  }
  return h;
}

static void enter(handle *h) { h->in_call = 1; }

/* Ends an n4tls call; false when the handle was freed during it. */
static int leave(handle *h) {
  h->in_call = 0;
  if (!h->free_pending) return 1;
  release(h);
  return 0;
}

static int get_bytes(napi_env env, napi_value value, unsigned char **data, size_t *len) {
  napi_typedarray_type type;
  napi_value buffer;
  size_t offset;
  void *raw;
  if (napi_get_typedarray_info(env, value, &type, len, &raw, &buffer, &offset) != napi_ok ||
      type != napi_uint8_array) {
    return 0;
  }
  *data = raw;
  return 1;
}

static int get_string(napi_env env, napi_value value, char *out, size_t cap) {
  size_t len;
  return napi_get_value_string_utf8(env, value, out, cap, &len) == napi_ok && len + 1 < cap;
}

static napi_value make_bytes(napi_env env, const unsigned char *data, size_t len) {
  napi_value buffer, array;
  void *raw;
  if (napi_create_arraybuffer(env, len, &raw, &buffer) != napi_ok) return NULL;
  if (len > 0) memcpy(raw, data, len);
  if (napi_create_typedarray(env, napi_uint8_array, len, buffer, 0, &array) != napi_ok) return NULL;
  return array;
}

static napi_value wrap(napi_env env, handle *h) {
  napi_value external;
  if (napi_create_external(env, h, finalize, NULL, &external) != napi_ok) {
    finalize(env, h, NULL);
    throw_once(env, "n4tls: out of memory");
    return NULL;
  }
  if (napi_type_tag_object(env, external, &HANDLE_TAG) != napi_ok) {
    throw_once(env, "n4tls: could not tag the connection");
    return NULL;
  }
  return external;
}

static napi_value client_new(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  char group[64], suite[64];
  unsigned char *identity, *psk;
  size_t identity_len, psk_len;
  if (args(env, info, 4, argv) == NULL) return NULL;
  if (!get_string(env, argv[0], group, sizeof group) ||
      !get_string(env, argv[1], suite, sizeof suite) ||
      !get_bytes(env, argv[2], &identity, &identity_len) ||
      !get_bytes(env, argv[3], &psk, &psk_len)) {
    throw_once(env, "n4tls: invalid arguments");
    return NULL;
  }
  handle *h = calloc(1, sizeof *h);
  if (h == NULL) {
    throw_once(env, "n4tls: out of memory");
    return NULL;
  }
  h->tls = n4tls_client_new(group, suite, identity, identity_len, psk, psk_len);
  if (h->tls == NULL) {
    free(h);
    throw_once(env, "n4tls: OpenSSL rejected the configuration");
    return NULL;
  }
  return wrap(env, h);
}

static size_t lookup(void *user, const unsigned char *identity, size_t identity_len,
                     unsigned char *psk_out, size_t psk_out_cap) {
  handle *h = user;
  napi_env env = h->env;
  napi_value fn, global, arg, result, exception;
  unsigned char *psk;
  size_t psk_len;
  if (napi_get_reference_value(env, h->lookup, &fn) != napi_ok ||
      napi_get_global(env, &global) != napi_ok) {
    return 0;
  }
  arg = make_bytes(env, identity, identity_len);
  if (arg == NULL || napi_call_function(env, global, fn, 1, &arg, &result) != napi_ok) {
    napi_get_and_clear_last_exception(env, &exception);
    return 0;
  }
  if (!get_bytes(env, result, &psk, &psk_len) || psk_len == 0 || psk_len > psk_out_cap) return 0;
  memcpy(psk_out, psk, psk_len);
  return psk_len;
}

static napi_value server_new(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  char group[64], suite[64];
  napi_valuetype type;
  if (args(env, info, 3, argv) == NULL) return NULL;
  if (!get_string(env, argv[0], group, sizeof group) ||
      !get_string(env, argv[1], suite, sizeof suite) ||
      napi_typeof(env, argv[2], &type) != napi_ok || type != napi_function) {
    throw_once(env, "n4tls: invalid arguments");
    return NULL;
  }
  handle *h = calloc(1, sizeof *h);
  if (h == NULL) {
    throw_once(env, "n4tls: out of memory");
    return NULL;
  }
  h->env = env;
  if (napi_create_reference(env, argv[2], 1, &h->lookup) != napi_ok) {
    free(h);
    throw_once(env, "n4tls: out of memory");
    return NULL;
  }
  h->tls = n4tls_server_new(group, suite, lookup, h);
  if (h->tls == NULL) {
    napi_delete_reference(env, h->lookup);
    free(h);
    throw_once(env, "n4tls: OpenSSL rejected the configuration");
    return NULL;
  }
  return wrap(env, h);
}

static napi_value fail(napi_env env, handle *h) {
  throw_once(env, n4tls_last_error(h->tls));
  return NULL;
}

static napi_value closed(napi_env env) {
  throw_once(env, "n4tls: closed connection");
  return NULL;
}

static napi_value feed(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  unsigned char *data;
  size_t len;
  if (args(env, info, 2, argv) == NULL) return NULL;
  handle *h = get_handle(env, argv[0]);
  if (h == NULL) return NULL;
  if (!get_bytes(env, argv[1], &data, &len)) {
    throw_once(env, "n4tls: invalid arguments");
    return NULL;
  }
  if (n4tls_feed(h->tls, data, len) != 0) return fail(env, h);
  return NULL;
}

static napi_value handshake(napi_env env, napi_callback_info info) {
  napi_value argv[1], result;
  if (args(env, info, 1, argv) == NULL) return NULL;
  handle *h = get_handle(env, argv[0]);
  if (h == NULL) return NULL;
  enter(h);
  int state = n4tls_handshake(h->tls);
  if (!leave(h)) return closed(env);
  if (state == N4TLS_ERROR || state == N4TLS_CLOSED) return fail(env, h);
  CHECK(napi_get_boolean(env, state == N4TLS_DONE, &result));
  return result;
}

/* All plaintext available now; null once the peer sent close_notify. */
static napi_value read_plain(napi_env env, napi_callback_info info) {
  napi_value argv[1], result;
  if (args(env, info, 1, argv) == NULL) return NULL;
  handle *h = get_handle(env, argv[0]);
  if (h == NULL) return NULL;
  size_t cap = 16384, len = 0;
  unsigned char *buffer = malloc(cap);
  if (buffer == NULL) {
    throw_once(env, "n4tls: out of memory");
    return NULL;
  }
  for (;;) {
    if (cap - len < 16384) {
      unsigned char *grown = malloc(cap * 2);
      if (grown == NULL) break;
      memcpy(grown, buffer, len);
      n4tls_cleanse(buffer, len);
      free(buffer);
      buffer = grown;
      cap *= 2;
    }
    int n = n4tls_read(h->tls, buffer + len, cap - len);
    if (n > 0) {
      len += (size_t)n;
      continue;
    }
    if (n == N4TLS_ERROR) {
      n4tls_cleanse(buffer, len);
      free(buffer);
      return fail(env, h);
    }
    if (n == N4TLS_CLOSED && len == 0) {
      free(buffer);
      CHECK(napi_get_null(env, &result));
      return result;
    }
    break;
  }
  result = make_bytes(env, buffer, len);
  n4tls_cleanse(buffer, len);
  free(buffer);
  if (result == NULL) throw_once(env, "n4tls: out of memory");
  return result;
}

static napi_value write_plain(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  unsigned char *data;
  size_t len;
  if (args(env, info, 2, argv) == NULL) return NULL;
  handle *h = get_handle(env, argv[0]);
  if (h == NULL) return NULL;
  if (!get_bytes(env, argv[1], &data, &len)) {
    throw_once(env, "n4tls: invalid arguments");
    return NULL;
  }
  if (n4tls_write(h->tls, data, len) != 0) return fail(env, h);
  return NULL;
}

static napi_value shutdown_tls(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (args(env, info, 1, argv) == NULL) return NULL;
  handle *h = get_handle(env, argv[0]);
  if (h != NULL) n4tls_shutdown(h->tls);
  return NULL;
}

static napi_value take_output(napi_env env, napi_callback_info info) {
  napi_value argv[1], buffer, array;
  void *raw;
  if (args(env, info, 1, argv) == NULL) return NULL;
  handle *h = get_handle(env, argv[0]);
  if (h == NULL) return NULL;
  size_t len = n4tls_pending_output(h->tls);
  CHECK(napi_create_arraybuffer(env, len, &raw, &buffer));
  size_t taken = len > 0 ? n4tls_take_output(h->tls, raw, len) : 0;
  CHECK(napi_create_typedarray(env, napi_uint8_array, taken, buffer, 0, &array));
  return array;
}

static napi_value info_of(napi_env env, napi_callback_info info) {
  napi_value argv[1], result, group, cipher, identity;
  unsigned char id[N4TLS_MAX_IDENTITY];
  if (args(env, info, 1, argv) == NULL) return NULL;
  handle *h = get_handle(env, argv[0]);
  if (h == NULL) return NULL;
  size_t id_len = n4tls_peer_identity(h->tls, id, sizeof id);
  CHECK(napi_create_object(env, &result));
  CHECK(napi_create_string_utf8(env, n4tls_group(h->tls), NAPI_AUTO_LENGTH, &group));
  CHECK(napi_create_string_utf8(env, n4tls_cipher(h->tls), NAPI_AUTO_LENGTH, &cipher));
  if (id_len > 0) {
    identity = make_bytes(env, id, id_len);
    if (identity == NULL) CHECK(napi_generic_failure);
  } else {
    CHECK(napi_get_null(env, &identity));
  }
  CHECK(napi_set_named_property(env, result, "group", group));
  CHECK(napi_set_named_property(env, result, "cipher", cipher));
  CHECK(napi_set_named_property(env, result, "identity", identity));
  return result;
}

static napi_value export_keying_material(napi_env env, napi_callback_info info) {
  napi_value argv[3], result;
  char label[N4TLS_MAX_EXPORT_LABEL + 2];
  unsigned char out[N4TLS_MAX_EXPORT];
  uint32_t len;
  if (args(env, info, 3, argv) == NULL) return NULL;
  handle *h = get_handle(env, argv[0]);
  if (h == NULL) return NULL;
  if (!get_string(env, argv[1], label, sizeof label) ||
      napi_get_value_uint32(env, argv[2], &len) != napi_ok || len == 0 || len > sizeof out) {
    throw_once(env, "n4tls: invalid arguments");
    return NULL;
  }
  if (n4tls_export(h->tls, label, strlen(label), out, len) != 0) {
    n4tls_cleanse(out, sizeof out);
    return fail(env, h);
  }
  result = make_bytes(env, out, len);
  n4tls_cleanse(out, sizeof out);
  if (result == NULL) throw_once(env, "n4tls: out of memory");
  return result;
}

static napi_value free_tls(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  void *data = NULL;
  bool tagged = false;
  if (args(env, info, 1, argv) == NULL) return NULL;
  if (napi_check_object_type_tag(env, argv[0], &HANDLE_TAG, &tagged) != napi_ok || !tagged ||
      napi_get_value_external(env, argv[0], &data) != napi_ok || data == NULL) {
    return NULL;
  }
  handle *h = data;
  if (h->in_call) {
    h->free_pending = 1;
  } else {
    release(h);
  }
  return NULL;
}

static napi_value openssl_version(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result;
  CHECK(napi_create_string_utf8(env, n4tls_openssl_version(), NAPI_AUTO_LENGTH, &result));
  return result;
}

NAPI_MODULE_INIT(/* napi_env env, napi_value exports */) {
  napi_property_descriptor properties[] = {
      {"clientNew", NULL, client_new, NULL, NULL, NULL, napi_default, NULL},
      {"serverNew", NULL, server_new, NULL, NULL, NULL, napi_default, NULL},
      {"feed", NULL, feed, NULL, NULL, NULL, napi_default, NULL},
      {"handshake", NULL, handshake, NULL, NULL, NULL, napi_default, NULL},
      {"read", NULL, read_plain, NULL, NULL, NULL, napi_default, NULL},
      {"write", NULL, write_plain, NULL, NULL, NULL, napi_default, NULL},
      {"shutdown", NULL, shutdown_tls, NULL, NULL, NULL, napi_default, NULL},
      {"takeOutput", NULL, take_output, NULL, NULL, NULL, napi_default, NULL},
      {"info", NULL, info_of, NULL, NULL, NULL, napi_default, NULL},
      {"exportKeyingMaterial", NULL, export_keying_material, NULL, NULL, NULL, napi_default, NULL},
      {"free", NULL, free_tls, NULL, NULL, NULL, napi_default, NULL},
      {"opensslVersion", NULL, openssl_version, NULL, NULL, NULL, napi_default, NULL},
  };
  if (napi_define_properties(env, exports, sizeof properties / sizeof properties[0],
                             properties) != napi_ok) {
    return NULL;
  }
  return exports;
}
