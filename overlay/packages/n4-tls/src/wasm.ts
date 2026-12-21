import type { TlsBackend } from "./engine.ts";
import { nativeBackend, type NativeTls } from "./native.ts";

/** What scripts/build-wasm.ts exports: native/n4tls.h, plus the allocator. */
interface Exports {
  readonly memory: WebAssembly.Memory;
  readonly _initialize: () => void;
  readonly malloc: (size: number) => number;
  readonly free: (pointer: number) => void;
  readonly n4tls_client_new: (
    group: number,
    suite: number,
    identity: number,
    identityLength: number,
    psk: number,
    pskLength: number,
  ) => number;
  readonly n4tls_free: (tls: number) => void;
  readonly n4tls_feed: (tls: number, data: number, length: number) => number;
  readonly n4tls_handshake: (tls: number) => number;
  readonly n4tls_read: (tls: number, out: number, capacity: number) => number;
  readonly n4tls_write: (tls: number, data: number, length: number) => number;
  readonly n4tls_shutdown: (tls: number) => number;
  readonly n4tls_pending_output: (tls: number) => number;
  readonly n4tls_take_output: (tls: number, out: number, capacity: number) => number;
  readonly n4tls_group: (tls: number) => number;
  readonly n4tls_cipher: (tls: number) => number;
  readonly n4tls_export: (
    tls: number,
    label: number,
    labelLength: number,
    out: number,
    length: number,
  ) => number;
  readonly n4tls_openssl_version: () => number;
  readonly n4tls_last_error: (tls: number) => number;
  readonly n4tls_cleanse: (data: number, length: number) => void;
}

// n4tls.h's results.
const WANT_INPUT = 0;
const DONE = 1;
const CLOSED = -2;

const READ_CHUNK = 16 * 1024;
const RANDOM_CHUNK = 65_536;
const WASI_EBADF = 8;
const ENOSYS = 52;

/**
 * The system calls the module links against. OpenSSL is seeded from `random_get` alone; there are
 * no files, no environment and no output.
 */
function systemImports(memory: () => ArrayBufferLike): WebAssembly.Imports {
  const noFile = () => WASI_EBADF;
  return {
    env: {
      emscripten_notify_memory_growth: () => undefined,
      __syscall_getdents64: () => -ENOSYS,
    },
    wasi_snapshot_preview1: {
      random_get: (pointer: number, length: number) => {
        for (let offset = 0; offset < length; offset += RANDOM_CHUNK) {
          const size = Math.min(RANDOM_CHUNK, length - offset);
          // getRandomValues throws rather than return weak bytes, which fails the handshake.
          crypto.getRandomValues(new Uint8Array(memory() as ArrayBuffer, pointer + offset, size));
        }
        return 0;
      },
      clock_time_get: (_clock: number, _precision: bigint, out: number) => {
        // oxlint-disable-next-line t3code/no-global-date -- OpenSSL's clock, outside any Effect runtime.
        const now = BigInt(Date.now()) * 1_000_000n;
        new DataView(memory()).setBigUint64(out, now, true);
        return 0;
      },
      environ_sizes_get: (count: number, size: number) => {
        const view = new DataView(memory());
        view.setUint32(count, 0, true);
        view.setUint32(size, 0, true);
        return 0;
      },
      environ_get: () => 0,
      fd_close: noFile,
      fd_read: noFile,
      fd_seek: noFile,
      fd_write: noFile,
    },
  };
}

function binding(wasm: Exports): NativeTls<number> {
  // Memory may grow, which detaches old views, so every access takes a fresh one.
  const bytes = () => new Uint8Array(wasm.memory.buffer);
  const encoder = new TextEncoder();

  /** Runs `use` with a scratch buffer that is wiped before it is freed. */
  const scratch = <T>(size: number, use: (pointer: number) => T): T => {
    const pointer = wasm.malloc(Math.max(1, size));
    if (pointer === 0) throw new Error("out of memory");
    try {
      return use(pointer);
    } finally {
      wasm.n4tls_cleanse(pointer, size);
      wasm.free(pointer);
    }
  };
  const withBytes = <T>(data: Uint8Array, use: (pointer: number) => T): T =>
    scratch(data.length, (pointer) => {
      bytes().set(data, pointer);
      return use(pointer);
    });
  const withString = <T>(text: string, use: (pointer: number) => T): T =>
    withBytes(encoder.encode(`${text}\0`), use);
  const string = (pointer: number) => {
    const memory = bytes();
    return new TextDecoder().decode(memory.slice(pointer, memory.indexOf(0, pointer)));
  };
  const check = (tls: number, result: number) => {
    if (result < 0) throw new Error(string(wasm.n4tls_last_error(tls)) || "OpenSSL failed");
    return result;
  };

  return {
    clientNew: (group, ciphersuite, identity, psk) => {
      const tls = withString(group, (groupPointer) =>
        withString(ciphersuite, (suitePointer) =>
          withBytes(identity, (identityPointer) =>
            withBytes(psk, (pskPointer) =>
              wasm.n4tls_client_new(
                groupPointer,
                suitePointer,
                identityPointer,
                identity.length,
                pskPointer,
                psk.length,
              ),
            ),
          ),
        ),
      );
      if (tls === 0) throw new Error("OpenSSL refused the TLS configuration");
      return tls;
    },
    feed: (tls, ciphertext) =>
      withBytes(ciphertext, (pointer) => {
        check(tls, wasm.n4tls_feed(tls, pointer, ciphertext.length));
      }),
    handshake: (tls) => check(tls, wasm.n4tls_handshake(tls)) === DONE,
    read: (tls) =>
      scratch(READ_CHUNK, (pointer) => {
        const parts: Uint8Array[] = [];
        let length = 0;
        for (;;) {
          const result = wasm.n4tls_read(tls, pointer, READ_CHUNK);
          // The next read reports the close again, once this plaintext is delivered.
          if (result === CLOSED && length === 0) return null;
          if (result === CLOSED || result === WANT_INPUT) break;
          check(tls, result);
          parts.push(bytes().slice(pointer, pointer + result));
          length += result;
        }
        if (parts.length === 1) return parts[0]!;
        const plaintext = new Uint8Array(length);
        let offset = 0;
        for (const part of parts) {
          plaintext.set(part, offset);
          offset += part.length;
        }
        return plaintext;
      }),
    write: (tls, plaintext) =>
      withBytes(plaintext, (pointer) => {
        check(tls, wasm.n4tls_write(tls, pointer, plaintext.length));
      }),
    shutdown: (tls) => {
      wasm.n4tls_shutdown(tls);
    },
    takeOutput: (tls) => {
      const pending = wasm.n4tls_pending_output(tls);
      if (pending === 0) return new Uint8Array();
      return scratch(pending, (pointer) => {
        const taken = wasm.n4tls_take_output(tls, pointer, pending);
        return bytes().slice(pointer, pointer + taken);
      });
    },
    info: (tls) => ({
      group: string(wasm.n4tls_group(tls)),
      cipher: string(wasm.n4tls_cipher(tls)),
      identity: null,
    }),
    exportKeyingMaterial: (tls, label, length) =>
      withBytes(encoder.encode(label), (labelPointer) =>
        scratch(length, (pointer) => {
          check(tls, wasm.n4tls_export(tls, labelPointer, label.length, pointer, length));
          return bytes().slice(pointer, pointer + length);
        }),
      ),
    free: (tls) => wasm.n4tls_free(tls),
    opensslVersion: () => string(wasm.n4tls_openssl_version()),
  };
}

/** A client-only backend over n4tls.wasm, for browsers, whose own TLS can't do external PSKs. */
export async function wasmBackend(source: BufferSource | WebAssembly.Module): Promise<TlsBackend> {
  let memory: WebAssembly.Memory | undefined;
  const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
  const instance = await WebAssembly.instantiate(
    module,
    systemImports(() => memory!.buffer),
  );
  const wasm = instance.exports as unknown as Exports;
  memory = wasm.memory;
  wasm._initialize();
  return nativeBackend("wasm", binding(wasm));
}
