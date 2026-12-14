import { clientKey } from '../util/clientKey.js';

/**
 * A fixed-window per-client request limiter.
 *
 * The application-wide limits and route-specific Express stores share the
 * same client identity, bounded eviction policy and clock semantics.
 *
 * The window is fixed, not sliding, so a caller can burst up to 2x `limit`
 * across a window boundary. That is an accepted trade for O(1) memory per
 * client: this exists to stop a stranger monopolising the box, not to meter
 * anything precisely.
 */
const DEFAULT_WINDOW_MS = 60000;
export const MAX_TRACKED_CLIENTS = 10000;
const MS_PER_SECOND = 1000;

const DEFAULT_MESSAGE = "Too many requests. Please slow down and try again later";

const fixedWindow = (windowMs, maxClients) => {
    const hits = new Map();
    const hit = (key, now) => {
        const entry = hits.get(key);

        if (entry === undefined || now >= entry.resetAt) {
            // Deleted before it is written back, so a client whose window just
            // reset moves to the back of the queue.
            //
            // The eviction below takes the entry at the front of the Map, which
            // is insertion order - and set() on a key that is already there
            // keeps its original position. So the longer a client had been
            // using the instance the nearer the front it stayed, permanently,
            // and filling the table evicted the most established caller rather
            // than an idle one: a fresh counter, and twice the limit, handed to
            // the one client that had earned neither, while callers that went
            // away hours ago sat behind them untouched. This is what makes the
            // order "not seen for longest" rather than "here longest".
            //
            // Only on this branch. A client under its limit is counted below
            // without being moved, which costs nothing and loses nothing: an
            // active client passes through here once a window regardless, and
            // that is often enough to keep it away from the front.
            hits.delete(key);

            // Evicting the oldest single entry bounds memory without handing an
            // attacker a way to wipe everyone else's counter by rotating IPs.
            if (hits.size >= maxClients) hits.delete(hits.keys().next().value);

            const first = {count: 1, resetAt: now + windowMs};
            hits.set(key, first);
            return first;
        }

        entry.count += 1;
        return entry;
    };

    return {hit, hits};
};

// `maxClients` and `now` are injected by the tests: the eviction policy is only
// observable at the cap, and a fixed window can only be stepped over with a
// clock. Both default to the real thing.
export const createRateLimit = ({limit, windowMs = DEFAULT_WINDOW_MS, message = DEFAULT_MESSAGE,
    maxClients = MAX_TRACKED_CLIENTS, now: clock = Date.now}) => {
    const {hit, hits} = fixedWindow(windowMs, maxClients);

    const middleware = (req, res, next) => {
        const now = clock();
        const entry = hit(clientKey(req), now);
        // The first request always opens the window, even for a zero limit.
        if (entry.count > 1 && entry.count > limit) {
            res.setHeader("Retry-After", String(Math.ceil((entry.resetAt - now) / MS_PER_SECOND)));
            return res.status(429).json({message});
        }

        return next();
    };

    /** Drops all counters. Exists so tests do not have to wait out the window. */
    middleware.reset = () => hits.clear();

    return middleware;
};

// Each route gets its own bounded store. Unlike an interval-based store this
// needs no background timer, and the test harness can reset it between cases.
const routeStores = [];
export const resetRouteLimits = () => routeStores.forEach(store => store.resetAll());

export const routeLimitOptions = limit => {
    const {hit, hits} = fixedWindow(DEFAULT_WINDOW_MS, MAX_TRACKED_CLIENTS);
    const store = {
        localKeys: true,
        increment(key) {
            const {count, resetAt} = hit(key, Date.now());
            return {totalHits: count, resetTime: new Date(resetAt)};
        },
        decrement(key) {
            const entry = hits.get(key);
            if (entry && entry.count > 0) entry.count--;
        },
        resetKey(key) { hits.delete(key); },
        resetAll() { hits.clear(); }
    };
    routeStores.push(store);
    return {
        limit, windowMs: DEFAULT_WINDOW_MS, keyGenerator: clientKey, store,
        legacyHeaders: false, standardHeaders: "draft-6",
        handler: (_req, res) => res.status(429).set("Cache-Control", "no-store").json({message: DEFAULT_MESSAGE})
    };
};
