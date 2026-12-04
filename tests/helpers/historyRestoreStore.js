// A small async IndexedDB double. The restore store's real transitions run
// over these generic get/add/put/delete operations, rather than restating them
// in the tests. Native cross-page locking is also checked in Chromium.
export const stubHistoryRestoreStore = () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
    const records = new Map();
    const faults = {};
    let transactionTail = Promise.resolve();
    let nextOpen;
    const database = {
        transaction() {
            let read, requestedKey, mutation;
            const tx = {
                error: null,
                abort() { this.error = new DOMException("Aborted", "AbortError"); },
                objectStore() {
                    return {
                        get(key) { requestedKey = key; return read = {}; },
                        add(value, key) { mutation = {type: "add", value, key}; },
                        put(value, key) { mutation = {type: "put", value, key}; },
                        delete(key) { mutation = {type: "delete", key}; }
                    };
                }
            };

            transactionTail = transactionTail.then(() => {
                if (!faults.read) {
                    read.result = structuredClone(records.get(requestedKey));
                    read.onsuccess();
                }
                tx.error ??= faults.read ?? null;
                if (!tx.error && mutation) {
                    const {type, key, value} = mutation;
                    const exists = records.has(key);
                    tx.error = faults.write ?? (!exists ? faults.create : null) ?? null;
                    if (!tx.error && type === "add" && exists)
                        tx.error = new DOMException("Already present", "ConstraintError");
                    if (!tx.error) {
                        if (type === "delete") records.delete(key);
                        else records.set(key, structuredClone(value));
                    }
                }

                if (tx.error) tx.onabort();
                else tx.oncomplete();
            });

            return tx;
        },
        close() {}
    };

    Object.defineProperty(globalThis, "indexedDB", {configurable: true, value: {
        open() {
            const request = {result: database};
            const held = nextOpen;
            nextOpen = undefined;
            queueMicrotask(async () => {
                if (held) {
                    held.entered.resolve();
                    await held.release.promise;
                }
                request.onsuccess();
            });
            return request;
        }
    }});

    return {
        records, faults,
        holdNextOpen() {
            const held = {entered: Promise.withResolvers(), release: Promise.withResolvers()};
            nextOpen = held;
            return {entered: held.entered.promise, release: held.release.resolve};
        },
        restore() {
            if (original) Object.defineProperty(globalThis, "indexedDB", original);
            else delete globalThis.indexedDB;
        }
    };
};
