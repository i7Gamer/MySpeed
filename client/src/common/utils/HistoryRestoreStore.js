const DATABASE = "myspeed-history-restore";
const LEDGER = "pending";
const PENDING = "pending";
const REPEAT_PENDING = "repeat-pending";
const ACKNOWLEDGED = "acknowledged";
const STATES = new Set([PENDING, REPEAT_PENDING, ACKNOWLEDGED]);

const openLedger = () => new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open(DATABASE, 1);
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore(LEDGER);
    request.onblocked = () => {
        blocked = true;
        reject(new Error("History restore storage is blocked"));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
        if (blocked) request.result.close();
        else resolve(request.result);
    };
});

const operationFrom = (value) => {
    if (value === undefined) return undefined;
    // Previous checkouts stored the pending ID alone. Do not leave that
    // attempt behind and start over after an update.
    if (typeof value === "string" && value) return {id: value, state: PENDING};
    if (STATES.has(value?.state) && typeof value.id === "string" && value.id) return value;
    throw new Error("History restore storage returned an invalid operation");
};

const changeLedger = async (key, change) => {
    const db = await openLedger();
    try {
        // A readwrite transaction serializes claims and acknowledgments across
        // same-origin tabs, including ordinary HTTP dashboards. Do not send
        // anything until the browser reports that transaction committed.
        return await new Promise((resolve, reject) => {
            const transaction = db.transaction(LEDGER, "readwrite", {durability: "strict"});
            const store = transaction.objectStore(LEDGER);
            const read = store.get(key);
            let answer, failure;
            read.onsuccess = () => {
                try {
                    answer = change(store, operationFrom(read.result));
                } catch (error) {
                    failure = error;
                    transaction.abort();
                }
            };
            transaction.oncomplete = () => resolve(answer);
            transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("History restore storage aborted"));
        });
    } finally {
        db.close();
    }
};

const isPending = (operation, id) => operation !== undefined && operation.id === id && operation.state !== ACKNOWLEDGED;

export const historyRestoreStore = {
    claim: (key, createId, confirmation) => changeLedger(key, (store, previous) => {
        if (confirmation !== undefined) {
            // A stale confirmation cannot be transferred to a newer attempt or
            // another fingerprint. A confirmed resume uses the existing ID.
            if (!previous || previous.id !== confirmation?.id || previous.state !== confirmation.state
                || previous.state === PENDING) return {state: "confirmation-expired"};
            if (previous.state === REPEAT_PENDING) return previous;
        } else if (previous) {
            return previous.state === PENDING ? previous : {state: "confirmation-required", confirmation: previous};
        }

        const operation = {id: createId(), state: previous ? REPEAT_PENDING : PENDING};
        store.put(operation, key);
        return operation;
    }),
    owns: (key, id) => changeLedger(key, (_store, previous) => isPending(previous, id)),
    acknowledge: (key, id) => changeLedger(key, (store, previous) => {
        // Deleting the claim lets a picker that was already open treat the
        // same file as new. Keep one replace-in-place record per fingerprint.
        if (isPending(previous, id)) store.put({id, state: ACKNOWLEDGED}, key);
    })
};
