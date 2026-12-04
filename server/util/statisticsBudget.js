// Admission units, not a claim about V8's RSS. Each retained row needs at
// least 69 bytes of typed columns plus timeline/scratch storage; distinct
// stored strings are charged separately. This allowance is shared across the
// process, not refreshed per target, comparison window or parallel request.
const STATISTICS_WORK_BYTES = 32 * 1024 * 1024;
const MAX_ACTIVE_STATISTICS = 4;

export class StatisticsCapacityError extends Error {
    constructor(busy) {
        super(busy ? "Statistics are busy; try again shortly"
            : "This statistics range is too large. Select a shorter period or a single target.");
        this.status = busy ? 503 : 422;
        this.code = busy ? "STATISTICS_BUSY" : "STATISTICS_RANGE_TOO_LARGE";
    }
}

export const createStatisticsBudget = ({bytes = STATISTICS_WORK_BYTES, activeLimit = MAX_ACTIVE_STATISTICS} = {}) => {
    let used = 0;
    let active = 0;
    return async (work) => {
        if (active >= activeLimit) throw new StatisticsCapacityError(true);
        let held = 0;
        const reserve = (amount) => {
            if (!Number.isSafeInteger(amount) || amount < 0 || amount > bytes - held)
                throw new StatisticsCapacityError(false);
            if (amount > bytes - used) throw new StatisticsCapacityError(true);
            held += amount;
            used += amount;
        };
        active++;
        try {
            return await work(reserve);
        } finally {
            used -= held;
            active--;
        }
    };
};

export const withStatisticsBudget = createStatisticsBudget();
