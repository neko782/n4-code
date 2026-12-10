import ExpoModulesCore
import Foundation

private struct N4TlsError: Error, CustomStringConvertible {
  let description: String
}

/// One native connection. Every call and the free hold its lock, so a free never lands mid-call.
private final class Handle {
  private var tls: OpaquePointer?
  private let lock = NSLock()

  init(_ tls: OpaquePointer) { self.tls = tls }

  func use<T>(_ body: (OpaquePointer) throws -> T) throws -> T {
    lock.lock()
    defer { lock.unlock() }
    guard let tls else { throw N4TlsError(description: "n4tls: closed connection") }
    return try body(tls)
  }

  func free() {
    lock.lock()
    defer { lock.unlock() }
    if let tls { n4tls_free(tls) }
    tls = nil
  }
}

/// The client half of packages/n4-tls's NativeTls over n4tls.c. JS gets small integer ids.
public final class N4TlsModule: Module {
  private var handles: [Int: Handle] = [:]
  private var nextId = 1
  private let lock = NSLock()

  private func use<T>(_ id: Int, _ body: (OpaquePointer) throws -> T) throws -> T {
    lock.lock()
    let handle = handles[id]
    lock.unlock()
    guard let handle else { throw N4TlsError(description: "n4tls: closed connection") }
    return try handle.use(body)
  }

  private func failure(_ tls: OpaquePointer) -> N4TlsError {
    N4TlsError(description: String(cString: n4tls_last_error(tls)))
  }

  public func definition() -> ModuleDefinition {
    Name("N4Tls")

    Function("clientNew") { (group: String, suite: String, identity: Data, psk: Data) throws -> Int in
      var key = [UInt8](psk)
      // OPENSSL_cleanse, which the optimizer can't drop.
      defer { key.withUnsafeMutableBytes { n4tls_cleanse($0.baseAddress, $0.count) } }
      let id = [UInt8](identity)
      guard let tls = n4tls_client_new(group, suite, id, id.count, key, key.count) else {
        throw N4TlsError(description: "n4tls: OpenSSL rejected the configuration")
      }
      self.lock.lock()
      defer { self.lock.unlock() }
      // Ids stay positive and are never reused while open.
      while self.handles[self.nextId] != nil { self.nextId = self.nextId == Int.max ? 1 : self.nextId + 1 }
      let handleId = self.nextId
      self.nextId = self.nextId == Int.max ? 1 : self.nextId + 1
      self.handles[handleId] = Handle(tls)
      return handleId
    }

    Function("feed") { (id: Int, data: Data) throws in
      try self.use(id) { tls in
        let result = data.withUnsafeBytes { n4tls_feed(tls, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
        if result != 0 { throw self.failure(tls) }
      }
    }

    Function("handshake") { (id: Int) throws -> Bool in
      try self.use(id) { tls in
        let state = n4tls_handshake(tls)
        if state == N4TLS_ERROR || state == N4TLS_CLOSED { throw self.failure(tls) }
        return state == N4TLS_DONE
      }
    }

    // All plaintext available now; nil once the peer sent close_notify.
    Function("read") { (id: Int) throws -> Data? in
      try self.use(id) { tls in
        var out = Data()
        var chunk = [UInt8](repeating: 0, count: 16384)
        defer { chunk.withUnsafeMutableBytes { n4tls_cleanse($0.baseAddress, $0.count) } }
        while true {
          let n = n4tls_read(tls, &chunk, chunk.count)
          if n > 0 {
            out.append(chunk, count: Int(n))
            continue
          }
          if n == N4TLS_ERROR { throw self.failure(tls) }
          if n == N4TLS_CLOSED && out.isEmpty { return nil }
          return out
        }
      }
    }

    Function("write") { (id: Int, data: Data) throws in
      try self.use(id) { tls in
        let result = data.withUnsafeBytes { n4tls_write(tls, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
        if result != 0 { throw self.failure(tls) }
      }
    }

    Function("shutdown") { (id: Int) throws in
      try self.use(id) { tls in _ = n4tls_shutdown(tls) }
    }

    Function("takeOutput") { (id: Int) throws -> Data in
      try self.use(id) { tls in
        let pending = n4tls_pending_output(tls)
        var out = [UInt8](repeating: 0, count: pending)
        let taken = pending > 0 ? n4tls_take_output(tls, &out, pending) : 0
        return Data(out.prefix(taken))
      }
    }

    Function("info") { (id: Int) throws -> [String: Any] in
      try self.use(id) { tls in
        [
          "group": String(cString: n4tls_group(tls)),
          "cipher": String(cString: n4tls_cipher(tls)),
          // A Swift nil in [String: Any?] doesn't reach JS as null.
          "identity": NSNull(),
        ]
      }
    }

    Function("exportKeyingMaterial") { (id: Int, label: String, length: Int) throws -> Data in
      try self.use(id) { tls in
        guard length > 0, length <= Int(N4TLS_MAX_EXPORT) else {
          throw N4TlsError(description: "n4tls: invalid arguments")
        }
        var out = [UInt8](repeating: 0, count: length)
        defer { out.withUnsafeMutableBytes { n4tls_cleanse($0.baseAddress, $0.count) } }
        // The String bridges to a NUL-terminated C string; its UTF-8 length excludes the NUL.
        if n4tls_export(tls, label, label.utf8.count, &out, length) != 0 { throw self.failure(tls) }
        return Data(out)
      }
    }

    Function("free") { (id: Int) in
      self.lock.lock()
      let handle = self.handles.removeValue(forKey: id)
      self.lock.unlock()
      handle?.free()
    }

    Function("opensslVersion") { () -> String in
      String(cString: n4tls_openssl_version())
    }

    OnDestroy {
      self.lock.lock()
      let open = Array(self.handles.values)
      self.handles.removeAll()
      self.lock.unlock()
      open.forEach { $0.free() }
    }
  }
}
