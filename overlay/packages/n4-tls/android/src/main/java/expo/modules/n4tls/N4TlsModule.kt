package expo.modules.n4tls

import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private class N4TlsClosedException : CodedException("n4tls: closed connection")

/**
 * The client half of packages/n4-tls's NativeTls over n4tls.c. JS gets small integer ids, not
 * pointers: Android's tagged heap pointers don't fit a JS number.
 */
class N4TlsModule : Module() {
  private val handles = HashMap<Int, Long>()
  private var nextId = 1

  private fun handle(id: Int): Long = synchronized(handles) { handles[id] } ?: throw N4TlsClosedException()

  override fun definition() = ModuleDefinition {
    Name("N4Tls")

    Function("clientNew") { group: String, suite: String, identity: ByteArray, psk: ByteArray ->
      val tls = try {
        N4TlsNative.clientNew(group, suite, identity, psk)
      } finally {
        psk.fill(0)
      }
      synchronized(handles) {
        val id = nextId++
        handles[id] = tls
        id
      }
    }
    Function("feed") { id: Int, data: ByteArray -> N4TlsNative.feed(handle(id), data) }
    Function("handshake") { id: Int -> N4TlsNative.handshake(handle(id)) }
    Function("read") { id: Int -> N4TlsNative.read(handle(id)) }
    Function("write") { id: Int, data: ByteArray -> N4TlsNative.write(handle(id), data) }
    Function("shutdown") { id: Int -> N4TlsNative.shutdown(handle(id)) }
    Function("takeOutput") { id: Int -> N4TlsNative.takeOutput(handle(id)) }
    Function("info") { id: Int ->
      val tls = handle(id)
      mapOf("group" to N4TlsNative.group(tls), "cipher" to N4TlsNative.cipher(tls), "identity" to null)
    }
    Function("free") { id: Int ->
      synchronized(handles) { handles.remove(id) }?.let { N4TlsNative.free(it) }
    }
    Function("opensslVersion") { N4TlsNative.opensslVersion() }

    OnDestroy {
      val open = synchronized(handles) { handles.values.toList().also { handles.clear() } }
      open.forEach { N4TlsNative.free(it) }
    }
  }
}
