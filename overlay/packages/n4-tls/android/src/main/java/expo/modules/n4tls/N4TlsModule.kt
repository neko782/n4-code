package expo.modules.n4tls

import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private class N4TlsClosedException : CodedException("n4tls: closed connection")

private class N4TlsExhaustedException : CodedException("n4tls: too many connections")

/** One native connection. Every call and the free hold its lock, so a free never lands mid-call. */
private class Handle(private var tls: Long) {
  fun <T> use(block: (Long) -> T): T = synchronized(this) {
    if (tls == 0L) throw N4TlsClosedException()
    block(tls)
  }

  fun free() = synchronized(this) {
    if (tls != 0L) N4TlsNative.free(tls)
    tls = 0L
  }
}

/**
 * The client half of packages/n4-tls's NativeTls over n4tls.c. JS gets small integer ids, not
 * pointers: Android's tagged heap pointers don't fit a JS number.
 */
class N4TlsModule : Module() {
  private val handles = HashMap<Int, Handle>()
  private var nextId = 1

  private fun <T> use(id: Int, block: (Long) -> T): T =
    (synchronized(handles) { handles[id] } ?: throw N4TlsClosedException()).use(block)

  override fun definition() = ModuleDefinition {
    Name("N4Tls")

    Function("clientNew") { group: String, suite: String, identity: ByteArray, psk: ByteArray ->
      val tls = try {
        N4TlsNative.clientNew(group, suite, identity, psk)
      } finally {
        psk.fill(0)
      }
      synchronized(handles) {
        if (handles.size >= Int.MAX_VALUE - 1) {
          N4TlsNative.free(tls)
          throw N4TlsExhaustedException()
        }
        // Ids stay positive and are never reused while open.
        while (handles.containsKey(nextId)) nextId = if (nextId == Int.MAX_VALUE) 1 else nextId + 1
        val id = nextId
        nextId = if (nextId == Int.MAX_VALUE) 1 else nextId + 1
        handles[id] = Handle(tls)
        id
      }
    }
    Function("feed") { id: Int, data: ByteArray -> use(id) { N4TlsNative.feed(it, data) } }
    Function("handshake") { id: Int -> use(id) { N4TlsNative.handshake(it) } }
    Function("read") { id: Int -> use(id) { N4TlsNative.read(it) } }
    Function("write") { id: Int, data: ByteArray -> use(id) { N4TlsNative.write(it, data) } }
    Function("shutdown") { id: Int -> use(id) { N4TlsNative.shutdown(it) } }
    Function("takeOutput") { id: Int -> use(id) { N4TlsNative.takeOutput(it) } }
    Function("info") { id: Int ->
      use(id) {
        mapOf("group" to N4TlsNative.group(it), "cipher" to N4TlsNative.cipher(it), "identity" to null)
      }
    }
    Function("exportKeyingMaterial") { id: Int, label: String, length: Int ->
      use(id) { N4TlsNative.exportKeyingMaterial(it, label, length) }
    }
    Function("free") { id: Int -> synchronized(handles) { handles.remove(id) }?.free() }
    Function("opensslVersion") { N4TlsNative.opensslVersion() }

    OnDestroy {
      val open = synchronized(handles) { handles.values.toList().also { handles.clear() } }
      open.forEach { it.free() }
    }
  }
}
