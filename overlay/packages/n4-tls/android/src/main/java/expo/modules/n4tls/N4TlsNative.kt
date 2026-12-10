package expo.modules.n4tls

/** n4tls_jni.c: one call per n4tls.h function. Handles are n4tls pointers. */
internal object N4TlsNative {
  init {
    System.loadLibrary("n4tls")
  }

  @JvmStatic external fun clientNew(group: String, suite: String, identity: ByteArray, psk: ByteArray): Long
  @JvmStatic external fun free(handle: Long)
  @JvmStatic external fun feed(handle: Long, data: ByteArray)
  @JvmStatic external fun handshake(handle: Long): Boolean
  @JvmStatic external fun read(handle: Long): ByteArray?
  @JvmStatic external fun write(handle: Long, data: ByteArray)
  @JvmStatic external fun shutdown(handle: Long)
  @JvmStatic external fun takeOutput(handle: Long): ByteArray
  @JvmStatic external fun group(handle: Long): String
  @JvmStatic external fun cipher(handle: Long): String
  @JvmStatic external fun exportKeyingMaterial(handle: Long, label: String, length: Int): ByteArray
  @JvmStatic external fun opensslVersion(): String
}
