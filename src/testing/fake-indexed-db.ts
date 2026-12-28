// ---- minimal IndexedDB fake -------------------------------------------------

class FakeRequest<T> {
  result!: T;
  error: DOMException | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;
}

export function fakeIndexedDb(options: { quotaBytes?: number; failOpen?: boolean } = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  let version = 0;
  let opens = 0;
  const size = (data: Map<string, unknown>) => [...data.values()].reduce<number>((total, value) => total + JSON.stringify(value).length, 0);
  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore(name: string) {
      stores.set(name, new Map());
    },
    close() {},
    onversionchange: null as (() => void) | null,
    transaction(name: string, mode: IDBTransactionMode) {
      const committed = stores.get(name);
      if (!committed) throw new DOMException("no store", "NotFoundError");
      const working = new Map(committed);
      let pending = 0;
      let finished = false;
      const tx = {
        error: null as DOMException | null,
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        aborted: false,
        abort() {
          if (finished) throw new DOMException("finished", "InvalidStateError");
          tx.aborted = true;
          finished = true;
          setTimeout(() => tx.onabort?.(), 0);
        },
        objectStore: () => store,
      };
      const finish = () => {
        if (pending || finished) return;
        finished = true;
        if (options.quotaBytes !== undefined && size(working) > options.quotaBytes) {
          tx.error = new DOMException("The quota has been exceeded.", "QuotaExceededError");
          tx.onerror?.();
          tx.onabort?.();
          return;
        }
        if (mode === "readwrite") stores.set(name, working);
        tx.oncomplete?.();
      };
      const schedule = (work: () => void) => {
        pending += 1;
        setTimeout(() => {
          pending -= 1;
          if (!tx.aborted) work();
          finish();
        }, 0);
      };
      const writable = () => {
        if (mode !== "readwrite") throw new DOMException("read only", "ReadOnlyError");
      };
      const store = {
        getAll() {
          const request = new FakeRequest<unknown[]>();
          schedule(() => {
            request.result = [...working.values()].map(value => structuredClone(value));
            request.onsuccess?.();
          });
          return request;
        },
        put(value: { key: string }) {
          writable();
          const request = new FakeRequest<string>();
          schedule(() => {
            working.set(value.key, structuredClone(value));
            request.onsuccess?.();
          });
          return request;
        },
        delete(key: string) {
          writable();
          const request = new FakeRequest<undefined>();
          schedule(() => {
            working.delete(key);
            request.onsuccess?.();
          });
          return request;
        },
      };
      return tx;
    },
  };
  const factory = {
    open(_name: string, requested: number) {
      opens += 1;
      const request = new FakeRequest<typeof db>();
      setTimeout(() => {
        if (options.failOpen) {
          request.error = new DOMException("denied", "UnknownError");
          request.onerror?.();
          return;
        }
        request.result = db;
        if (requested > version) {
          version = requested;
          request.onupgradeneeded?.();
        }
        request.onsuccess?.();
      }, 0);
      return request;
    },
  };
  return { factory: factory as unknown as IDBFactory, stores, opens: () => opens };
}
