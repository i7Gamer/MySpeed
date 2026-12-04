import * as config from '../controller/config.js';
import { comparePassword } from '../util/passwordComparison.js';
import { readPasswords } from '../util/passwordHeader.js';
import { announceSetupToken, matchesSetupToken } from '../util/setupToken.js';
import { isLoopbackRequest, namesForeignOrigin, namesLoopbackHost } from '../util/clientAddress.js';
import { clientKey } from '../util/clientKey.js';
import { hasCurrentSession, sessionGeneration, SESSION_COOKIE } from '../util/session.js';
import { readSessionResetEpoch } from '../util/sessionResetEpoch.js';
import { authPolicyRevision } from '../util/authPolicy.js';
import { trustedProxyUser } from '../util/trustedProxyAuth.js';
import { readCookies } from '../util/cookies.js';
import { PASSWORD_REQUIRED, SERVER_BUSY, SETUP_TOKEN_REQUIRED, TOO_MANY_ATTEMPTS } from '../util/authOutcome.js';

/**
 * Every wrong password costs a full bcrypt comparison, so an unauthenticated
 * caller must not be able to ask for an unbounded number of them. Only failed
 * attempts are counted, and only when a password was actually supplied - a
 * request with no header does no work and is never throttled, which keeps
 * read-access browsing unaffected.
 */
const ATTEMPT_WINDOW_MS = 60000;
const MAX_FAILED_ATTEMPTS = 20;
export const MAX_TRACKED_CLIENTS = 10000;

/**
 * How many comparisons one client may have in flight at once.
 *
 * This is what bounds a burst. Confirmed failures are recorded only *after* a
 * comparison comes back wrong, so a batch arriving together is still under the
 * failure limit when it is admitted - the failure count cannot stop it, because
 * none of it has failed yet. This cap is what does.
 *
 * Being precise about the bound, because the obvious reading is too generous:
 * it caps *concurrency*, not the total for the window. A caller who refills
 * each slot as it frees gets roughly twice the failure budget's worth of
 * comparisons before the lockout bites - the last full set is already reserved
 * when the count reaches the limit. So the honest guarantee is "on the order of
 * the budget", not "at most the budget", and either way it is bounded work that
 * ends in a locked window rather than the unbounded run the old shape allowed.
 *
 * Only wrong guesses end in that lockout, so a caller whose comparisons succeed
 * is bounded by this cap alone - which is why the count it keeps has to track
 * reality exactly rather than approximately. Two earlier shapes did not; see
 * liveReservations.
 */
const MAX_ATTEMPTS_IN_FLIGHT = MAX_FAILED_ATTEMPTS;

/**
 * How many comparisons the whole server will hold at once, whoever asked.
 *
 * The cap above is per client, and a client is an address: twenty addresses, or
 * one IPv6 subscriber with a /56 of them, each got their own twenty and between
 * them kept the one thread comparing for as long as they liked. Nothing bounded
 * the sum.
 *
 * Comparisons run one at a time (util/passwordComparison.js), so this is the
 * length of a queue and therefore a wait: at the default cost a comparison is
 * well under a tenth of a second, which puts the last caller admitted a few
 * seconds from an answer. Past it a caller is told the server is busy and to
 * come back in a second, which costs them nothing from their failure budget.
 *
 * A multiple of the per-client cap rather than equal to it, so that one address
 * at its own limit cannot be the reason everybody else is refused.
 */
const CLIENTS_AT_THEIR_CAP_BEFORE_FULL = 3;
export const MAX_ATTEMPTS_IN_FLIGHT_TOTAL = MAX_ATTEMPTS_IN_FLIGHT * CLIENTS_AT_THEIR_CAP_BEFORE_FULL;

// Confirmed wrong guesses per client in the current window. Only a comparison
// that came back wrong lands here, which is the whole point of splitting it from
// the reservation below: a correct password never touches this, so a burst of
// correct logins can never lock a client out of their own instance.
const failedAttempts = new Map();

// Comparisons currently running per client. A reservation, taken before the
// comparison and released after it whatever the outcome - so it bounds the work
// in flight without being the thing that decides a lockout.
const attemptsInFlight = new Map();

const isLockedOut = (key) => {
    const entry = failedAttempts.get(key);
    return entry !== undefined && Date.now() < entry.resetAt && entry.count >= MAX_FAILED_ATTEMPTS;
};

/**
 * Records guesses that have been compared and come back wrong.
 *
 * `attempts` because a request can carry more than one: `x-password` and
 * `password` are independent headers and asUtf8 gives a second reading of the
 * latter, so readPasswords can return three candidates - all attacker-chosen,
 * all compared. Charging one for the list gave a caller who splits guesses
 * across both headers two or three tries per counted attempt. A cooperating
 * client is unaffected: writePasswordHeaders puts the same password in both, and
 * readPasswords deduplicates, so the ordinary request still costs one.
 */
const recordFailure = (key, attempts = 1) => {
    const now = Date.now();
    const entry = failedAttempts.get(key);

    if (entry === undefined || now >= entry.resetAt) {
        // A key the map already holds is refreshed, not added: deleting it
        // first means the size check below only fires when the map would
        // actually grow. Without this, refreshing an expired entry in a full
        // table evicted the entry at the head for nothing - and the head is not
        // necessarily stale, because Map.set keeps a refreshed key at its
        // original position while its window moves forward, so the entry
        // sitting there can be a lockout still running. Spending it handed an
        // attacker at the failure budget a fresh window for the price of one
        // wrong guess from any expired client. The delete also moves the
        // refreshed key to the tail, which is where the newest entry belongs
        // for the eviction order to mean "oldest".
        failedAttempts.delete(key);

        // Evict the single oldest entry rather than dropping the whole map.
        // Clearing it wholesale meant an attacker rotating source addresses -
        // trivial with an IPv6 /64 - reset every counter including their own.
        if (failedAttempts.size >= MAX_TRACKED_CLIENTS)
            failedAttempts.delete(failedAttempts.keys().next().value);

        failedAttempts.set(key, {count: attempts, resetAt: now + ATTEMPT_WINDOW_MS});
        return;
    }

    entry.count += attempts;
};

/** Clears the throttle. Exists so tests do not have to wait out the window. */
export const resetFailedAttempts = () => {
    failedAttempts.clear();
    attemptsInFlight.clear();
};

/**
 * Reserves the right to run comparisons for a request, or refuses it.
 *
 * The check and the reservation in one synchronous body - the atomicity is the
 * point, not a convenience. This used to be two functions, isThrottled and
 * recordFailedAttempt, and every entry point separated them with awaits:
 * bcrypt.compare yields the event loop, so a batch of requests arriving
 * together all read the count before any of them had written to it, all passed
 * the limit, and all ran their comparisons. With both halves in one function
 * and no await between them, each caller's check sees every earlier caller's
 * reservation, however many are in flight.
 *
 * Two counters, because one was being asked to bound two different things and
 * could not do both. It has to bound the comparisons a client can have running
 * at once - otherwise a burst runs unbounded bcrypt work - and it has to bound
 * the wrong guesses a client may make in a window. Conflating them meant a
 * *correct* password spent the failure budget: twenty simultaneous correct
 * logins (a parent instance proxying a child re-authenticates by header on
 * every request, holding no session) locked the client out of its own instance
 * with "Too many failed password attempts", and on the node path that 429
 * surfaced as INVALID_URL - a healthy node reported as a bad address.
 *
 * So: the `settle` handed back with the admission releases the reservation
 * whatever the outcome, and only a comparison that came back wrong is recorded
 * as a failure. A caller who gets it right is charged nothing and leaves no
 * trace.
 *
 * The two refusals are told apart because they mean different things to the
 * caller. Out of failure budget is about *them* and lasts the window; at the
 * in-flight cap is about the server being busy comparing right now, clears as
 * soon as a slot frees, and must not be reported as a failed password - a
 * legitimate client that briefly overlapped its own correct logins would
 * otherwise be told its credentials were wrong.
 *
 * `attempts` is per readPasswords: a request can carry up to three
 * attacker-chosen candidates across the two headers, and counting one for the
 * list handed out free guesses.
 *
 * The separable halves are deliberately not exported. A route that could import
 * a bare check and a bare record is a route that can put an await between them;
 * this surface refuses the mistake instead of testing for it.
 *
 * /api/session and /api/prometheus/metrics authenticate outside this middleware
 * but spend these same counters, so an attacker cannot win a fresh budget by
 * switching between the three ways in.
 */
export const ATTEMPT_ADMITTED = "admitted";
export const ATTEMPT_LOCKED_OUT = "locked_out";
export const ATTEMPT_BUSY = "busy";

/**
 * A reservation cannot outlive this.
 *
 * Every path that reserves also releases in a `finally`, so in principle this
 * never fires. It exists because the cost of being wrong is asymmetric: the
 * failure count expires on its own, but a held reservation has nothing else to
 * clear it, so one missed release would wedge that caller at the cap for the
 * life of the process - a permanent lockout, which is a worse fault than the
 * one this counter was split in two to fix. A stale reservation is discarded
 * instead, which at worst lets a burst through a window late.
 */
const IN_FLIGHT_MAX_AGE_MS = ATTEMPT_WINDOW_MS;

/**
 * The reservations a client currently holds, each owned by the request that
 * took it.
 *
 * Identity is the point. Two simpler shapes were tried and both drifted,
 * because a release that cannot say which reservation is its own has to guess:
 *
 * - Release the oldest, and a leaked reservation is quietly consumed by the
 *   next caller's release while its orphan takes the leak's place. The deficit
 *   never clears and the backstop never gets to expire anything.
 * - Release the newest, and under sustained load the oldest is never released
 *   at all: it ages past the window and is swept while its comparison is still
 *   running, so true concurrency climbs by a capful every window while the
 *   counter reads twenty.
 *
 * Neither is a rounding error - both compound - and no ordering rule fixes it,
 * because the information needed is which reservation belongs to the caller.
 * So `reserveAttempt` hands back the release for exactly the reservations it
 * took. A leak expires on its own deadline whatever the traffic, a busy
 * client's live reservations are never touched by someone else's release, and
 * a release arriving after its own reservation was swept finds nothing of its
 * own and does nothing.
 *
 * The list is bounded by the cap, so it holds at most twenty entries.
 */
const liveReservations = (key, now) => {
    const held = attemptsInFlight.get(key);
    if (held === undefined) return null;

    // Anything past its deadline is a reservation whose release never arrived;
    // every path releases in a `finally`, so this is a backstop.
    const live = held.filter((reservation) => now < reservation.staleAt);

    if (live.length === 0) {
        attemptsInFlight.delete(key);
        return null;
    }

    if (live.length !== held.length) attemptsInFlight.set(key, live);

    return live;
};

/**
 * Releases the reservations one request took, and records the failures they
 * turned out to be.
 *
 * `failed` is how many of them came back wrong: 0 for a caller who got it
 * right, which is what keeps a correct password off the failure budget, and 0
 * again when the comparison never ran, so an internal error cannot spend it.
 */
const releaseWith = (key, ticket) => {
    // Released once, whatever the caller does. Removing the reservations is
    // naturally idempotent - they are gone the second time - but recording the
    // failures is not, so a second call would charge the budget twice and halve
    // it. No path calls this more than once today; the guard is here so that
    // stays true of a path someone adds later, rather than being a property
    // this file has to be re-read to confirm.
    let settled = false;

    return ({failed = 0} = {}) => {
        if (settled) return;
        settled = true;

        const live = liveReservations(key, Date.now());

        if (live !== null) {
            const remaining = live.filter((reservation) => reservation.ticket !== ticket);

            if (remaining.length > 0) attemptsInFlight.set(key, remaining);
            else attemptsInFlight.delete(key);
        }

        if (failed > 0) recordFailure(key, failed);
    };
};

/**
 * Every comparison the server is holding, for all clients together.
 *
 * Walked rather than kept as a running number: a counter would have to be
 * decremented by expiry as well as by release, and expiry is lazy, so it would
 * drift upwards with every reservation that went stale unobserved. The walk is
 * short by construction - the total it enforces is what bounds the map.
 *
 * The keys are copied first because liveReservations deletes as it sweeps.
 */
const totalInFlight = (now) => [...attemptsInFlight.keys()]
    .reduce((total, key) => total + (liveReservations(key, now)?.length ?? 0), 0);

/** Releases nothing, for the refusals and for a request that carried no guess. */
const releaseNothing = () => undefined;

export const reserveAttempt = (req, attempts = 1) => {
    const key = clientKey(req);
    const now = Date.now();

    if (isLockedOut(key)) return {outcome: ATTEMPT_LOCKED_OUT, settle: releaseNothing};

    const live = liveReservations(key, now) ?? [];
    if (live.length + attempts > MAX_ATTEMPTS_IN_FLIGHT)
        return {outcome: ATTEMPT_BUSY, settle: releaseNothing};

    /*
     * And across every client, after the caller's own cap so that a client at
     * its limit is not counted against the server as well.
     *
     * This is also what bounds the map. It used to be capped at
     * MAX_TRACKED_CLIENTS by evicting the oldest key, which under-counted a
     * live reservation; now every key holds at least one live reservation and
     * there can be no more of those than this total, and the count that
     * enforces it sweeps every stale one on the way past - including those of
     * a client who never comes back, which lazy per-client expiry never saw.
     */
    if (totalInFlight(now) + attempts > MAX_ATTEMPTS_IN_FLIGHT_TOTAL)
        return {outcome: ATTEMPT_BUSY, settle: releaseNothing};

    // One token per request, shared by the reservations it took, so the release
    // finds exactly its own however the list has changed since.
    const ticket = Symbol("attempt");
    const staleAt = now + IN_FLIGHT_MAX_AGE_MS;

    attemptsInFlight.set(key,
        live.concat(Array.from({length: attempts}, () => ({ticket, staleAt}))));

    return {outcome: ATTEMPT_ADMITTED, settle: releaseWith(key, ticket)};
};

/** A request that carried no guess: nothing reserved, nothing to release. */
export const NOTHING_RESERVED = Object.freeze({outcome: ATTEMPT_ADMITTED, settle: releaseNothing});

export const clearFailedAttempts = (req) => failedAttempts.delete(clientKey(req));

/**
 * Whether an instance with no password may serve this caller unchallenged.
 *
 * Local callers keep working so development, the console and the container
 * healthcheck are unaffected; everyone else needs the setup token.
 *
 * Local means both a loopback socket and a Host that names this machine. A
 * forwarder that terminates on loopback without adding a header hands every
 * remote caller a loopback socket, and until now that alone opened the whole
 * admin API with the setup token never asked for; such requests still name
 * the public host. Here rather than in isLoopbackRequest, which the HTTPS
 * redirect shares and which must keep treating a proxied request as local.
 *
 * And not one a browser attributes to another origin: see namesForeignOrigin,
 * including for what that check cannot see. It is a narrowing, and the waiver
 * behind a proxy that rewrites Host and declares nothing is still open to a
 * caller that is not a browser.
 */
export const allowsPasswordlessAccess = (req) =>
    process.env.ALLOW_NO_PASSWORD === "true"
    || (isLoopbackRequest(req) && namesLoopbackHost(req) && !namesForeignOrigin(req));

const tooManyAttempts = (res) =>
    res.status(429).json({
        message: "Too many failed password attempts. Please try again later",
        type: TOO_MANY_ATTEMPTS
    });

/**
 * The server is already comparing as many passwords for this caller as it will
 * run at once. Transient and nothing to do with the credentials, so it says so
 * and invites an immediate retry rather than spending the caller's budget.
 */
const RETRY_AFTER_SECONDS = 1;

const busyComparing = (res) =>
    res.status(503)
        .set("Retry-After", String(RETRY_AFTER_SECONDS))
        .json({message: "The server is busy checking passwords. Please try again", type: SERVER_BUSY});

/**
 * Handles a request against an instance that has no password configured.
 *
 * Waving these through unconditionally is what made a fresh install on a public
 * address an unauthenticated admin API. Callers that are demonstrably local, or
 * an operator who has set ALLOW_NO_PASSWORD, still get in unchallenged; everyone
 * else has to present the setup token printed to the server log at boot.
 */
const handleUnconfigured = (req, res, next) => {
    if (allowsPasswordlessAccess(req)) {
        req.viewMode = false;
        return next();
    }

    const candidates = readPasswords(req);

    // Reserved once per candidate: the list is whatever the caller chose to put
    // in the two headers. matchesSetupToken is synchronous, so nothing can
    // interleave here - but the reservation is still taken and settled, because
    // this path shares the counters with the two that do await.
    const admission = candidates.length > 0
        ? reserveAttempt(req, candidates.length)
        : NOTHING_RESERVED;

    if (admission.outcome === ATTEMPT_LOCKED_OUT) return tooManyAttempts(res);
    if (admission.outcome === ATTEMPT_BUSY) return busyComparing(res);

    let matched = false;
    let compared = false;

    try {
        matched = candidates.some(matchesSetupToken);
        compared = true;
    } finally {
        // In a finally like the other two paths, so a throw cannot leave the
        // reservation held - an unreleased one has no expiry short of the sweep
        // above, and the three paths sharing these counters should not each
        // release them differently.
        //
        // The release is unconditional; the charge is not. A throw here is the
        // server's fault, and charging the caller's failure budget for it would
        // let an internal error lock them out for the window.
        admission.settle({failed: compared && !matched ? candidates.length : 0});
    }

    if (matched) {
        clearFailedAttempts(req);
        req.viewMode = false;
        return next();
    }

    // Printed here, not only at boot: an instance whose password is removed
    // while it runs never saw the startup banner, so the token this message
    // points at had never been issued and only a restart would produce one.
    announceSetupToken();

    return res.status(401).json({
        message: "This instance has no password set. Use the setup token from the server log, then set a password",
        type: SETUP_TOKEN_REQUIRED
    });
};

export default (allowViewAccess) => async (req, res, next) => {
    /**
     * A demo admits everyone, and everyone it admits may use it.
     *
     * Set explicitly, and set to false. This was the one path out of the
     * middleware that left the flag alone, so it arrived at the routes as
     * undefined - falsy, and therefore indistinguishable from the operator to
     * every `if (req.viewMode)` redaction downstream. That is not what a demo
     * should disclose, but it is what a demo should *permit*: preview mode
     * answers a run with a generated result, and marking the caller a viewer
     * would hide the one button they came to press.
     *
     * So the two questions were separated rather than conflated. This flag is
     * the permission, and it is honest here. What the server will disclose is
     * isUntrustedReader, which knows about demos.
     */
    if (process.env.PREVIEW_MODE === "true") {
        req.viewMode = false;
        return next();
    }

    // A session costs no bcrypt comparison and cannot be read by script on the
    // page, which is the whole reason the client no longer keeps the password.
    // Recognized tokens verify the shared reset epoch; no password is compared.
    // Every value the browser sent, not the first: under BASE_PATH it can hold
    // a cookie at two paths, and the longest-path one being stale must not
    // hide a live session one entry along.
    if (await hasCurrentSession(readCookies(req, SESSION_COOKIE), readSessionResetEpoch)) {
        req.viewMode = false;
        return next();
    }

    // A proxy the operator has vouched for already signed this caller in
    // (upstream #767: Authelia, Authentik, forward-auth setups). The check is
    // pure - socket address against the configured proxies, header present -
    // so it costs no database read and no comparison, and an
    // unconfigured instance never reaches this either: the trusted header
    // admits the caller before handleUnconfigured would ask for the setup
    // token, which is right, because the proxy has done the asking.
    if (trustedProxyUser(req) !== null) {
        req.viewMode = false;
        return next();
    }

    const generation = sessionGeneration();
    const policyRevision = authPolicyRevision();
    const passwordHash = await config.getValue("password");
    const passwordLevel = await config.getValue("passwordLevel");

    const authenticationChanged = () =>
        generation !== sessionGeneration() || policyRevision !== authPolicyRevision();
    const retryAuthentication = () => res.status(401).json({
        message: "Authentication changed. Please try again", type: PASSWORD_REQUIRED
    });

    // Both reads may yield to a password or access-policy commit. In particular,
    // a stale no-password snapshot must never admit an old setup credential.
    if (authenticationChanged()) return retryAuthentication();

    if (passwordHash === config.NO_PASSWORD) return handleUnconfigured(req, res, next);

    const candidates = readPasswords(req);

    // Refused or reserved in the one atomic call - see reserveAttempt for why
    // the check and the write must not be separable. Neither refusal answers
    // here: read access may still be on offer below, and both wait for that to
    // be settled.
    const admission = candidates.length > 0
        ? reserveAttempt(req, candidates.length)
        : NOTHING_RESERVED;

    if (admission.outcome === ATTEMPT_ADMITTED && candidates.length > 0) {
        // The reservation is released however this ends, including on a throw
        // from bcrypt - a malformed hash would otherwise leak it and wedge the
        // caller at the in-flight cap for the rest of the window.
        let matched = false;
        let compared = false;

        try {
            // Asynchronous on purpose: bcrypt.compareSync holds the only thread
            // for the entire cost of the hash, so a handful of wrong passwords
            // stalled every other request on the server, /api/health included.
            for (const candidate of candidates) {
                if (await comparePassword(candidate, passwordHash)) {
                    matched = true;
                    break;
                }
            }

            compared = true;
        } finally {
            // Only what was actually compared and found wrong is a failure. A
            // correct password leaves the failure budget untouched, so a burst
            // of legitimate logins can never lock a client out - and a throw
            // from bcrypt is the server's fault, so it releases the reservation
            // without spending the caller's budget either.
            admission.settle({failed: compared && !matched ? candidates.length : 0});
        }

        if (matched) {
            const currentHash = await config.getValue("password");
            // No await after this guard: a password replaced during comparison
            // cannot authorize a request, even if restored to the same hash.
            if (currentHash !== passwordHash || generation !== sessionGeneration())
                return res.status(401).json({message: "Authentication changed. Please try again", type: PASSWORD_REQUIRED});
            clearFailedAttempts(req);
            req.viewMode = false;
            return next();
        }
    }

    // Failed comparisons also yield; their read-only fallback belongs to the
    // policy observed before comparison, not to whatever now guards the API.
    if (authenticationChanged()) return retryAuthentication();

    if (passwordLevel === "read" && allowViewAccess) {
        req.viewMode = true;
        return next();
    }

    if (admission.outcome === ATTEMPT_LOCKED_OUT) return tooManyAttempts(res);
    if (admission.outcome === ATTEMPT_BUSY) return busyComparing(res);

    return res.status(401).json({
        message: "Please provide the correct password in the header",
        type: PASSWORD_REQUIRED
    });
};
