// Admission units, not a claim about V8's RSS. Each retained row needs at
// least 69 bytes of typed columns plus timeline/scratch storage; distinct
// stored strings are charged separately. This allowance is shared across the
// process, not refreshed per target, comparison window or parallel request.
const STATISTICS_WORK_BYTES = 32 * 1024 * 1024;
const MAX_ACTIVE_STATISTICS = 4;
const MAX_WAITING_STATISTICS = 4;
const STATISTICS_WAIT_MS = 500;

export const STATISTICS_BUSY = "STATISTICS_BUSY";

export class StatisticsCapacityError extends Error {
    constructor(busy) {
        super(busy ? "Statistics are busy; try again shortly"
            : "This statistics range is too large. Select a shorter period or a single target.");
        this.status = busy ? 503 : 422;
        this.code = busy ? STATISTICS_BUSY : "STATISTICS_RANGE_TOO_LARGE";
    }
}

export const createStatisticsBudget = ({
    bytes = STATISTICS_WORK_BYTES,
    activeLimit = MAX_ACTIVE_STATISTICS,
    waitLimit = MAX_WAITING_STATISTICS,
    waitMs = STATISTICS_WAIT_MS
} = {}) => {
    let used = 0;
    let active = 0;
    const waiting = new Set();

    // Only admission waits. A partial scan cannot queue while holding bytes.
    const acquire = async (signal) => {
        signal?.throwIfAborted();
        if (active < activeLimit && waiting.size === 0) {
            active++;
            return;
        }
        if (waiting.size >= waitLimit) throw new StatisticsCapacityError(true);
        await new Promise((resolve, reject) => {
            const deadline = performance.now() + waitMs;
            let timeout;
            const finish = (settle) => {
                if (!waiting.delete(waiter)) return;
                clearTimeout(timeout);
                signal?.removeEventListener("abort", abort);
                settle();
            };
            const expire = () => finish(() => reject(new StatisticsCapacityError(true)));
            const abort = () => finish(() => reject(signal.reason));
            const waiter = () => {
                if (signal?.aborted) abort();
                else if (performance.now() >= deadline) expire();
                else finish(() => {
                    active++;
                    resolve();
                });
            };
            waiting.add(waiter);
            signal?.addEventListener("abort", abort, {once: true});
            timeout = setTimeout(expire, waitMs);
        });
    };

    return async (work, signal) => {
        await acquire(signal);
        let held = 0;
        const reserve = (amount) => {
            signal?.throwIfAborted();
            if (!Number.isSafeInteger(amount) || amount < 0 || amount > bytes - held)
                throw new StatisticsCapacityError(false);
            if (amount > bytes - used) throw new StatisticsCapacityError(true);
            held += amount;
            used += amount;
        };
        reserve.temporarily = (amount) => {
            reserve(amount);
            let released = false;
            return () => {
                if (released) return;
                released = true;
                held -= amount;
                used -= amount;
            };
        };
        try {
            signal?.throwIfAborted();
            return await work(reserve);
        } finally {
            used -= held;
            active--;
            for (const next of waiting) {
                if (active >= activeLimit) break;
                next();
            }
        }
    };
};

export const withStatisticsBudget = createStatisticsBudget();
