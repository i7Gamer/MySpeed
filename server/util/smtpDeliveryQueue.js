// One FIFO across all relays and event types. Admit a normal multi-relay
// fanout without allowing detached notifications to accumulate indefinitely.
const MAX_ACTIVE_SMTP_DELIVERIES = 4;
const MAX_WAITING_SMTP_DELIVERIES = 16;
const SMTP_QUEUE_WAIT_MS = 60_000;

export class SmtpQueueFullError extends Error {
    constructor(report) {
        super("Email notification skipped: the SMTP pending queue is full");
        this.name = "SmtpQueueFullError";
        this.report = report;
    }
}

const waitExpired = () => new Error("SMTP delivery expired while waiting to send");

export const createSmtpDeliveryQueue = ({
    maxActive = MAX_ACTIVE_SMTP_DELIVERIES,
    maxWaiting = MAX_WAITING_SMTP_DELIVERIES,
    queueWaitMs = SMTP_QUEUE_WAIT_MS,
    now = () => performance.now()
} = {}) => {
    const waiting = [];
    let active = 0;
    let reportedFull = false;

    const start = ({task, resolve}) => {
        active++;
        resolve((async () => {
            try {
                return await task();
            } finally {
                // Hold the slot until the transport actually settles, including
                // when aborting a delivery. Starting another early defeats the cap.
                active--;
                drain();
            }
        })());
    };

    const remove = (index) => {
        const [entry] = waiting.splice(index, 1);
        reportedFull = false;
        clearTimeout(entry.timer);
        return entry;
    };

    const drain = () => {
        while (active < maxActive && waiting.length > 0) {
            const entry = remove(0);
            // A slot can open before a delayed timer callback is dispatched.
            // Don't start a delivery whose queue budget has already expired.
            if (now() >= entry.expiresAt) entry.reject(waitExpired());
            else start(entry);
        }
    };

    return (task) => new Promise((resolve, reject) => {
        const entry = {task, resolve, reject};
        if (active < maxActive && waiting.length === 0) return start(entry);

        if (waiting.length >= maxWaiting) {
            const report = !reportedFull;
            reportedFull = true;
            return reject(new SmtpQueueFullError(report));
        }

        entry.expiresAt = now() + queueWaitMs;
        entry.timer = setTimeout(() => {
            const index = waiting.indexOf(entry);
            if (index < 0) return;
            remove(index).reject(waitExpired());
        }, queueWaitMs);
        waiting.push(entry);
    });
};

export const queueSmtpDelivery = createSmtpDeliveryQueue();
