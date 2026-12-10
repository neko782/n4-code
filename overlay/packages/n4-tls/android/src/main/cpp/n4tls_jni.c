/* JNI calls for N4TlsNative.kt, one per n4tls.h call. A thrown exception means the connection is dead. */
#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <openssl/crypto.h>

#include "n4tls.h"

#define JNI(name) JNIEXPORT JNICALL Java_expo_modules_n4tls_N4TlsNative_##name
#define TLS(handle) ((n4tls *)(intptr_t)(handle))

/* Throws unless a Java exception is already pending: JNI allows no further calls then. */
static void throw_state(JNIEnv *env, const char *message) {
  if ((*env)->ExceptionCheck(env)) return;
  jclass type = (*env)->FindClass(env, "java/lang/IllegalStateException");
  if (type != NULL) (*env)->ThrowNew(env, type, message);
}

static jbyteArray bytes(JNIEnv *env, const unsigned char *data, size_t len) {
  jbyteArray array = (*env)->NewByteArray(env, (jsize)len);
  if (array != NULL && len > 0) (*env)->SetByteArrayRegion(env, array, 0, (jsize)len, (const jbyte *)data);
  return array;
}

/* Copies a Java byte array into `out`; false when it is longer than `cap`. */
static int copy_in(JNIEnv *env, jbyteArray array, unsigned char *out, size_t cap, size_t *len) {
  if (array == NULL) return 0;
  jsize n = (*env)->GetArrayLength(env, array);
  if (n < 0 || (size_t)n > cap) return 0;
  (*env)->GetByteArrayRegion(env, array, 0, n, (jbyte *)out);
  if ((*env)->ExceptionCheck(env)) return 0;
  *len = (size_t)n;
  return 1;
}

jlong JNI(clientNew)(JNIEnv *env, jclass type, jstring group, jstring suite, jbyteArray identity,
                     jbyteArray psk) {
  (void)type;
  unsigned char id[N4TLS_MAX_IDENTITY], key[N4TLS_MAX_PSK];
  size_t id_len, key_len;
  if (!copy_in(env, identity, id, sizeof id, &id_len) ||
      !copy_in(env, psk, key, sizeof key, &key_len)) {
    OPENSSL_cleanse(key, sizeof key);
    throw_state(env, "n4tls: invalid arguments");
    return 0;
  }
  /* A NULL here leaves an OutOfMemoryError pending: release and return without more calls. */
  const char *g = (*env)->GetStringUTFChars(env, group, NULL);
  const char *s = g != NULL ? (*env)->GetStringUTFChars(env, suite, NULL) : NULL;
  n4tls *tls = g && s ? n4tls_client_new(g, s, id, id_len, key, key_len) : NULL;
  OPENSSL_cleanse(key, sizeof key);
  if (s) (*env)->ReleaseStringUTFChars(env, suite, s);
  if (g) (*env)->ReleaseStringUTFChars(env, group, g);
  if (tls == NULL) throw_state(env, "n4tls: OpenSSL rejected the configuration");
  return (jlong)(intptr_t)tls;
}

void JNI(free)(JNIEnv *env, jclass type, jlong handle) {
  (void)env, (void)type;
  n4tls_free(TLS(handle));
}

void JNI(feed)(JNIEnv *env, jclass type, jlong handle, jbyteArray data) {
  (void)type;
  jsize n = (*env)->GetArrayLength(env, data);
  jbyte *raw = (*env)->GetByteArrayElements(env, data, NULL);
  if (raw == NULL) return;
  int result = n4tls_feed(TLS(handle), (const unsigned char *)raw, (size_t)n);
  (*env)->ReleaseByteArrayElements(env, data, raw, JNI_ABORT);
  if (result != 0) throw_state(env, n4tls_last_error(TLS(handle)));
}

jboolean JNI(handshake)(JNIEnv *env, jclass type, jlong handle) {
  (void)type;
  int state = n4tls_handshake(TLS(handle));
  if (state == N4TLS_ERROR || state == N4TLS_CLOSED) {
    throw_state(env, n4tls_last_error(TLS(handle)));
    return JNI_FALSE;
  }
  return state == N4TLS_DONE ? JNI_TRUE : JNI_FALSE;
}

/* All plaintext available now; null once the peer sent close_notify. */
jbyteArray JNI(read)(JNIEnv *env, jclass type, jlong handle) {
  (void)type;
  size_t cap = 16384, len = 0;
  unsigned char *buffer = malloc(cap);
  if (buffer == NULL) {
    throw_state(env, "n4tls: out of memory");
    return NULL;
  }
  for (;;) {
    if (cap - len < 16384) {
      unsigned char *grown = realloc(buffer, cap * 2);
      if (grown == NULL) break;
      buffer = grown;
      cap *= 2;
    }
    int n = n4tls_read(TLS(handle), buffer + len, cap - len);
    if (n > 0) {
      len += (size_t)n;
      continue;
    }
    if (n == N4TLS_ERROR) {
      OPENSSL_cleanse(buffer, len);
      free(buffer);
      throw_state(env, n4tls_last_error(TLS(handle)));
      return NULL;
    }
    if (n == N4TLS_CLOSED && len == 0) {
      free(buffer);
      return NULL;
    }
    break;
  }
  jbyteArray result = bytes(env, buffer, len);
  OPENSSL_cleanse(buffer, len);
  free(buffer);
  return result;
}

void JNI(write)(JNIEnv *env, jclass type, jlong handle, jbyteArray data) {
  (void)type;
  jsize n = (*env)->GetArrayLength(env, data);
  jbyte *raw = (*env)->GetByteArrayElements(env, data, NULL);
  if (raw == NULL) return;
  int result = n4tls_write(TLS(handle), (const unsigned char *)raw, (size_t)n);
  (*env)->ReleaseByteArrayElements(env, data, raw, JNI_ABORT);
  if (result != 0) throw_state(env, n4tls_last_error(TLS(handle)));
}

void JNI(shutdown)(JNIEnv *env, jclass type, jlong handle) {
  (void)env, (void)type;
  n4tls_shutdown(TLS(handle));
}

jbyteArray JNI(takeOutput)(JNIEnv *env, jclass type, jlong handle) {
  (void)type;
  size_t len = n4tls_pending_output(TLS(handle));
  if (len == 0) return (*env)->NewByteArray(env, 0);
  unsigned char *buffer = malloc(len);
  if (buffer == NULL) {
    throw_state(env, "n4tls: out of memory");
    return NULL;
  }
  size_t taken = n4tls_take_output(TLS(handle), buffer, len);
  jbyteArray result = bytes(env, buffer, taken);
  free(buffer);
  return result;
}

jstring JNI(group)(JNIEnv *env, jclass type, jlong handle) {
  (void)type;
  return (*env)->NewStringUTF(env, n4tls_group(TLS(handle)));
}

jstring JNI(cipher)(JNIEnv *env, jclass type, jlong handle) {
  (void)type;
  return (*env)->NewStringUTF(env, n4tls_cipher(TLS(handle)));
}

jbyteArray JNI(exportKeyingMaterial)(JNIEnv *env, jclass type, jlong handle, jstring label,
                                     jint length) {
  (void)type;
  unsigned char out[N4TLS_MAX_EXPORT];
  if (label == NULL || length <= 0 || (size_t)length > sizeof out) {
    throw_state(env, "n4tls: invalid arguments");
    return NULL;
  }
  /* A NULL here leaves an OutOfMemoryError pending. */
  const char *l = (*env)->GetStringUTFChars(env, label, NULL);
  if (l == NULL) return NULL;
  int result = n4tls_export(TLS(handle), l, strlen(l), out, (size_t)length);
  (*env)->ReleaseStringUTFChars(env, label, l);
  if (result != 0) {
    OPENSSL_cleanse(out, sizeof out);
    throw_state(env, n4tls_last_error(TLS(handle)));
    return NULL;
  }
  jbyteArray array = bytes(env, out, (size_t)length);
  OPENSSL_cleanse(out, sizeof out);
  return array;
}

jstring JNI(opensslVersion)(JNIEnv *env, jclass type) {
  (void)type;
  return (*env)->NewStringUTF(env, n4tls_openssl_version());
}
