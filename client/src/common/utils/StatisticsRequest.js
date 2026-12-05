import {request, RequestError} from "@/common/utils/RequestUtil";

const RETRY_LIMIT = 2;
const MAX_RETRY_WAIT_MS = 3_000;
const MIN_RETRY_WAIT_MS = 100;
const DEFAULT_RETRY_WAIT_MS = 1_000;
const MS_PER_SECOND = 1_000;
const BUSY = "STATISTICS_BUSY";
const RANGE = "STATISTICS_RANGE_TOO_LARGE";

const retryAfter = (header) => {
    if (!header) return null;
    const value = header.trim();
    const delay = /^\d+$/.test(value) ? Number(value) * MS_PER_SECOND : Date.parse(value) - Date.now();
    return Number.isNaN(delay) ? null : Math.max(MIN_RETRY_WAIT_MS, delay);
};

const wait = (ms, signal) => {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const abort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", abort, {once: true});
    });
};

const failure = (status, message, capacity) =>
    Object.assign(new RequestError(status, message), {capacity});

const readStatisticsResponse = async (response, path, signal) => {
    signal?.throwIfAborted();
    if (response.ok) return {ok: true, payload: await response.json()};

    const advertised = response.status === 503 ? retryAfter(response.headers.get("Retry-After")) : null;
    // A retry hint suffices to handle a 503. Cancel instead of waiting for
    // that body and do not keep the response scope alive during the delay.
    let details = null;
    if (advertised !== null) response.body?.cancel().catch(() => {});
    else details = await response.json().catch(() => null);
    signal?.throwIfAborted();
    const message = details?.message ?? `Request to ${path} failed with status ${response.status}`;
    if (response.status === 422 && details?.code === RANGE) throw failure(422, message, "range");
    if (response.status !== 503 || (advertised === null && details?.code !== BUSY))
        throw failure(response.status, message);
    return {ok: false, delay: advertised ?? DEFAULT_RETRY_WAIT_MS, message};
};

// Only this idempotent read retries, with the same node and query. Longer
// Retry-After values are not retried earlier than the producer requested.
export const statisticsRequest = async (path, {node, signal} = {}) => {
    const consume = (response) => readStatisticsResponse(response, path, signal);
    for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        const outcome = await request(path, "GET", null, {}, {node, signal, consume});
        signal?.throwIfAborted();
        if (outcome.ok) return outcome.payload;
        if (attempt === RETRY_LIMIT || outcome.delay > MAX_RETRY_WAIT_MS)
            throw failure(503, outcome.message, "busy");
        await wait(outcome.delay, signal);
    }
};
