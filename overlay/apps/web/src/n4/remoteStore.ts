import type { SavedRemote } from "@t3tools/n4-gateway";
import type { RemoteStore } from "@t3tools/n4-gateway/web";

const DATABASE = "n4-remotes";
const STORE = "remotes";

const settled = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });

/**
 * This browser's paired servers and their keys, in IndexedDB. Any script of this origin can read
 * them, so the hosted build serves nothing but the app and allows no other scripts.
 */
export function indexedDbRemoteStore(): RemoteStore {
  let database: Promise<IDBDatabase> | undefined;
  const open = () => {
    database ??= (() => {
      const request = indexedDB.open(DATABASE, 1);
      request.addEventListener("upgradeneeded", () =>
        request.result.createObjectStore(STORE, { keyPath: "deviceId" }),
      );
      return settled(request);
    })().catch((cause: unknown) => {
      database = undefined;
      throw cause;
    });
    return database;
  };
  const read = async <T>(run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
    settled(run((await open()).transaction(STORE).objectStore(STORE)));
  /** Resolves once the change is on disk, not merely accepted. */
  const write = async (run: (store: IDBObjectStore) => void): Promise<void> => {
    const transaction = (await open()).transaction(STORE, "readwrite", { durability: "strict" });
    run(transaction.objectStore(STORE));
    await new Promise<void>((resolve, reject) => {
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
  };
  return {
    all: () => read<SavedRemote[]>((store) => store.getAll()),
    get: (deviceId) => read<SavedRemote | undefined>((store) => store.get(deviceId)),
    put: (remote) => write((store) => store.put(remote)),
    delete: (deviceId) => write((store) => store.delete(deviceId)),
  };
}
