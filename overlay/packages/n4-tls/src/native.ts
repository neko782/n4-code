import { N4_TLS } from "./config.ts";
import {
  checkClientOptions,
  checkExporter,
  checkNegotiated,
  isValidIdentity,
  type TlsBackend,
  type TlsEngine,
  type TlsEngineHandlers,
} from "./engine.ts";

/**
 * The calls native/n4tls.c exposes, one to one. The Electron addon and the mobile module both
 * implement this; throwing means OpenSSL failed and the connection is dead.
 */
export interface NativeTls<Handle> {
  readonly clientNew: (
    group: string,
    ciphersuite: string,
    identity: Uint8Array,
    psk: Uint8Array,
  ) => Handle;
  readonly serverNew?: (
    group: string,
    ciphersuite: string,
    lookup: (identity: Uint8Array) => Uint8Array | undefined,
  ) => Handle;
  readonly feed: (handle: Handle, ciphertext: Uint8Array) => void;
  /** True once the handshake completed with the PSK and no certificate. */
  readonly handshake: (handle: Handle) => boolean;
  /** All plaintext available now (possibly empty), or null after the peer's close_notify. */
  readonly read: (handle: Handle) => Uint8Array | null;
  readonly write: (handle: Handle, plaintext: Uint8Array) => void;
  readonly shutdown: (handle: Handle) => void;
  readonly takeOutput: (handle: Handle) => Uint8Array;
  readonly info: (handle: Handle) => {
    readonly group: string;
    readonly cipher: string;
    readonly identity: Uint8Array | null;
  };
  readonly exportKeyingMaterial: (handle: Handle, label: string, length: number) => Uint8Array;
  readonly free: (handle: Handle) => void;
  readonly opensslVersion: () => string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function engine<Handle>(
  binding: NativeTls<Handle>,
  create: () => Handle,
  handlers: TlsEngineHandlers,
): TlsEngine {
  let handle: Handle | undefined;
  let secure = false;

  const release = () => {
    if (handle === undefined) return;
    binding.free(handle);
    handle = undefined;
  };
  const flush = () => {
    if (handle === undefined) return;
    const out = binding.takeOutput(handle);
    if (out.length > 0) handlers.ciphertext(out);
  };
  const fail = (error: string | undefined) => {
    if (handle === undefined) return;
    flush();
    release();
    handlers.closed(error);
  };
  const pump = () => {
    if (handle === undefined) return;
    if (!secure) {
      const done = binding.handshake(handle);
      flush();
      if (!done) return;
      const raw = binding.info(handle);
      const info = {
        group: raw.group,
        cipher: raw.cipher,
        identity: raw.identity ? decoder.decode(raw.identity) : undefined,
      };
      const violation = checkNegotiated(info);
      if (violation) return fail(violation);
      secure = true;
      handlers.secure(info);
    }
    // oxlint-disable-next-line no-unmodified-loop-condition -- Handlers may close (and free) it.
    while (handle !== undefined) {
      const plaintext = binding.read(handle);
      flush();
      if (plaintext === null) return fail(undefined);
      if (plaintext.length === 0) return;
      handlers.plaintext(plaintext);
    }
  };
  const guarded = (step: () => void) => {
    try {
      step();
    } catch (error) {
      fail(message(error));
    }
  };

  guarded(() => {
    handle = create();
    pump();
  });
  return {
    receive: (ciphertext) =>
      guarded(() => {
        if (handle === undefined) return;
        binding.feed(handle, ciphertext);
        pump();
      }),
    write: (plaintext) =>
      guarded(() => {
        if (handle === undefined || !secure) throw new Error("not connected");
        binding.write(handle, plaintext);
        flush();
      }),
    exportKeyingMaterial: (label, length) => {
      checkExporter(label, length);
      if (handle === undefined || !secure) throw new Error("not connected");
      return binding.exportKeyingMaterial(handle, label, length);
    },
    close: () =>
      guarded(() => {
        if (handle === undefined) return;
        binding.shutdown(handle);
        fail(undefined);
      }),
  };
}

/** A backend over the native driver: the Electron addon or the mobile module. */
export function nativeBackend<Handle>(name: string, binding: NativeTls<Handle>): TlsBackend {
  return {
    name,
    client: (options, handlers) => {
      checkClientOptions(options);
      return engine(
        binding,
        () =>
          binding.clientNew(
            N4_TLS.group,
            N4_TLS.ciphersuite,
            encoder.encode(options.identity),
            options.psk,
          ),
        handlers,
      );
    },
    server: (options, handlers) => {
      const serverNew = binding.serverNew;
      if (!serverNew) throw new Error(`${name} cannot accept TLS connections`);
      return engine(
        binding,
        () =>
          serverNew(N4_TLS.group, N4_TLS.ciphersuite, (raw) => {
            const identity = decoder.decode(raw);
            return isValidIdentity(identity) ? options.lookup(identity) : undefined;
          }),
        handlers,
      );
    },
  };
}
