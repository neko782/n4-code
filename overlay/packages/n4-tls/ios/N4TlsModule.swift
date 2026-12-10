import ExpoModulesCore
import Foundation

private struct N4TlsError: Error, CustomStringConvertible {
  let description: String
}

/// The client half of packages/n4-tls's NativeTls over n4tls.c. JS gets small integer ids.
public final class N4TlsModule: Module {
  private var handles: [Int: OpaquePointer] = [:]
  private var nextId = 1
  private let lock = NSLock()

  private func handle(_ id: Int) throws -> OpaquePointer {
    lock.lock()
    defer { lock.unlock() }
    guard let tls = handles[id] else { throw N4TlsError(description: "n4tls: closed connection") }
    return tls
  }

  private func failure(_ tls: OpaquePointer) -> N4TlsError {
    N4TlsError(description: String(cString: n4tls_last_error(tls)))
  }

  public func definition() -> ModuleDefinition {
    Name("N4Tls")

    Function("clientNew") { (group: String, suite: String, identity: Data, psk: Data) throws -> Int in
      var key = [UInt8](psk)
      defer { key.withUnsafeMutableBytes { $0.initializeMemory(as: UInt8.self, repeating: 0) } }
      let id = [UInt8](identity)
      guard let tls = n4tls_client_new(group, suite, id, id.count, key, key.count) else {
        throw N4TlsError(description: "n4tls: OpenSSL rejected the configuration")
      }
      self.lock.lock()
      defer { self.lock.unlock() }
      let handleId = self.nextId
      self.nextId += 1
      self.handles[handleId] = tls
      return handleId
    }

    Function("feed") { (id: Int, data: Data) throws in
      let tls = try self.handle(id)
      let result = data.withUnsafeBytes { n4tls_feed(tls, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
      if result != 0 { throw self.failure(tls) }
    }

    Function("handshake") { (id: Int) throws -> Bool in
      let tls = try self.handle(id)
      let state = n4tls_handshake(tls)
      if state == N4TLS_ERROR || state == N4TLS_CLOSED { throw self.failure(tls) }
      return state == N4TLS_DONE
    }

    // All plaintext available now; nil once the peer sent close_notify.
    Function("read") { (id: Int) throws -> Data? in
      let tls = try self.handle(id)
      var out = Data()
      var chunk = [UInt8](repeating: 0, count: 16384)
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

    Function("write") { (id: Int, data: Data) throws in
      let tls = try self.handle(id)
      let result = data.withUnsafeBytes { n4tls_write(tls, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
      if result != 0 { throw self.failure(tls) }
    }

    Function("shutdown") { (id: Int) throws in
      n4tls_shutdown(try self.handle(id))
    }

    Function("takeOutput") { (id: Int) throws -> Data in
      let tls = try self.handle(id)
      let pending = n4tls_pending_output(tls)
      var out = [UInt8](repeating: 0, count: pending)
      let taken = pending > 0 ? n4tls_take_output(tls, &out, pending) : 0
      return Data(out.prefix(taken))
    }

    Function("info") { (id: Int) throws -> [String: Any?] in
      let tls = try self.handle(id)
      return [
        "group": String(cString: n4tls_group(tls)),
        "cipher": String(cString: n4tls_cipher(tls)),
        "identity": nil,
      ]
    }

    Function("free") { (id: Int) in
      self.lock.lock()
      let tls = self.handles.removeValue(forKey: id)
      self.lock.unlock()
      if let tls { n4tls_free(tls) }
    }

    Function("opensslVersion") { () -> String in
      String(cString: n4tls_openssl_version())
    }

    OnDestroy {
      self.lock.lock()
      let open = Array(self.handles.values)
      self.handles.removeAll()
      self.lock.unlock()
      open.forEach { n4tls_free($0) }
    }
  }
}
