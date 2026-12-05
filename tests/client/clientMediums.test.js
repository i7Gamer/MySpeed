import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { blockEnd, readSource, tagHolding, withoutJsComments } from "../helpers/source.js";

/**
 * The schedule offset switch, which a pointer could set and a keyboard could
 * not.
 *
 * It was a bare div with an onClick: no tab stop, no role, no key handler. The
 * dialog around it does the opposite in both directions - its presets are
 * SelectableOption, which carries tabIndex, role and activateOnKey, and its
 * advanced disclosure is a real button - so the one control a keyboard could
 * not reach sat between two it could. The app has fixed this shape repeatedly
 * (the pagination, the storage tabs); this was the last one left.
 */
describe("the schedule offset switch", () => {
    const dialog = readSource("client/src/common/components/FrequencyDialog/FrequencyDialog.jsx");

    it("is not a bare div carrying an onClick", () => {
        assert.doesNotMatch(dialog, /<div className="frequency-option" onClick=/,
            "a keyboard cannot focus or operate the offset switch");
    });

    it("answers the keyboard the way the rest of the app does", () => {
        const option = tagHolding(dialog, "frequency-option");

        assert.match(option, /role="switch"/, "the control announces as nothing");
        assert.match(option, /aria-checked=\{scheduleOffset\}/, "a reader is never told whether it is on");
        // The tab stop and the key handling come from the shared helper rather
        // than being spelled out again - it is what every other reachable div
        // in the app uses, and it declines keys aimed at a nested control.
        assert.match(option, /\{\.\.\.clickable\(/, "Tab walks past it and Enter does nothing");
    });

    // The two controls beside it, which were always reachable - so the fix is
    // consistency rather than a new idea.
    it("leaves the presets and the disclosure as they were", () => {
        assert.match(dialog, /<SelectableOption key=\{preset\.id\}/);
        assert.match(dialog, /frequency-advanced-toggle/);
    });
});

/**
 * A statistics page that keeps what it managed to load, and draws each half of
 * it as soon as that half is there.
 *
 * The aggregation and the recent-tests list were fetched in one Promise.all,
 * so either rejection set loadError and the page rendered the full-screen
 * error instead of the charts - discarding a statistics payload that had
 * arrived perfectly. Two independent requests gating one page doubles the
 * chance of showing nothing.
 *
 * allSettled answered the failures and left the waiting: both answers were
 * still applied in one handler, so the ten recent tests - a LIMIT 10 read that
 * comes back in milliseconds - sat in hand unused until the range scan beside
 * them finished. That is the latest-test card: a test that had just run was
 * already in the header and in the history list, and this page went on showing
 * the one before it for as long as the aggregation took. Each request applies
 * its own answer now; a same-scope refresh does not wait for the other.
 */
describe("loading the statistics page", () => {
    // Execute the actual plain-JS callback with controlled transport and
    // setters. An early/late answer or thrown setter cannot be proved from
    // names of helpers, dependency arrays, or nested .catch() calls.
    const page = withoutJsComments(readSource("client/src/pages/Statistics/Statistics.jsx"));
    const start = page.indexOf("const updateStats = useCallback(");
    assert.notEqual(start, -1, "statistics page loader is absent");
    const opening = page.indexOf("{", page.indexOf("=>", start));
    const load = page.slice(opening, blockEnd(page, opening) + 1);
    const SUMMARY = {tests: {total: 7}};
    const RECENT = [{id: 23}];
    const SCOPE = "fixture-scope";

    const harness = ({throws} = {}) => {
        const summary = Promise.withResolvers();
        const recent = Promise.withResolvers();
        const state = {summary: null, recent: null, error: null, loading: false};
        const displayError = new Error("fixture render setter failed");
        const calls = [];
        const fixture = {
            rangeQuery: () => new URLSearchParams(),
            dateRange: null, compare: "previous", applyCompare: () => {},
            targetFilter: null, currentNode: 0, scopeKey: SCOPE,
            statsController: {current: null}, requestGeneration: {current: 0},
            startTransition: (run) => run(),
            setLoading: (value) => { state.loading = value; },
            setLoadError: (error) => { state.error = error; },
            setStatistics: (value) => {
                if (throws === "summary") throw displayError;
                state.summary = value;
            },
            setRecentResult: (value) => {
                if (throws === "recent" && value.tests.length) throw displayError;
                state.recent = value;
            },
            statisticsRequest: () => { calls.push("summary"); return summary.promise; },
            jsonRequest: () => { calls.push("recent"); return recent.promise; },
            console: {error: () => {}}, RECENT_TESTS: 10
        };
        new Function(...Object.keys(fixture), load)(...Object.values(fixture));
        assert.deepEqual(calls, ["summary", "recent"]);
        return {summary, recent, state, displayError};
    };
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    it("does not hold either answer for the other", async () => {
        for (const first of ["summary", "recent"]) {
            const pending = harness();
            const second = first === "summary" ? "recent" : "summary";
            pending[first].resolve(first === "summary" ? SUMMARY : RECENT);
            await flush();
            assert.ok(pending.state[first], `${first} still waits for ${second}`);
            assert.equal(pending.state[second], null);
            pending[second].resolve(second === "summary" ? SUMMARY : RECENT);
            await flush();
            assert.ok(pending.state[second]);
        }
    });

    it("applies recent results independently of the aggregation", async () => {
        const {summary, recent, state} = harness();
        recent.resolve(RECENT);
        await flush();
        assert.deepEqual(state.recent, {scopeKey: SCOPE, tests: RECENT});
        assert.equal(state.summary, null);
        summary.resolve(SUMMARY);
        await flush();
        assert.deepEqual(state.recent, {scopeKey: SCOPE, tests: RECENT});
    });

    it("still reports a failed aggregation even when the recent tests succeeded", async () => {
        const {summary, recent, state} = harness();
        const failure = new Error("fixture aggregation failed");
        recent.resolve(RECENT);
        summary.reject(failure);
        await flush();
        assert.equal(state.error, failure);
        assert.equal(state.loading, false);
        assert.equal(state.summary, null);
        assert.deepEqual(state.recent, {scopeKey: SCOPE, tests: RECENT});
    });

    it("still catches a throw from either result's own handler", async () => {
        const aggregate = harness({throws: "summary"});
        aggregate.summary.resolve(SUMMARY);
        aggregate.recent.resolve(RECENT);
        const latest = harness({throws: "recent"});
        latest.summary.resolve(SUMMARY);
        latest.recent.resolve(RECENT);
        await flush();
        assert.equal(aggregate.state.error, aggregate.displayError);
        assert.equal(aggregate.state.loading, false);
        assert.deepEqual(aggregate.state.recent, {scopeKey: SCOPE, tests: RECENT});
        assert.equal(latest.state.error, null);
        assert.deepEqual(latest.state.recent, {scopeKey: SCOPE, tests: []});
        assert.deepEqual(latest.state.summary.tests, SUMMARY.tests);
    });

    it("keeps the page when only the recent tests fail", async () => {
        const {summary, recent, state} = harness();
        summary.resolve(SUMMARY);
        recent.reject(new Error("fixture recent request failed"));
        await flush();
        assert.equal(state.error, null);
        assert.equal(state.loading, false);
        assert.deepEqual(state.summary.tests, SUMMARY.tests);
        assert.deepEqual(state.recent, {scopeKey: SCOPE, tests: []});
    });
});

/**
 * And a node card that stops asking while nobody is looking.
 *
 * Each card polls every ten seconds, and each tick is two requests - proxied
 * through the parent to the child for every remote node. Nothing checked
 * whether the tab was visible, so a dashboard left open on the node list kept
 * asking indefinitely: six nodes is some 4,300 proxied requests an hour into
 * idle children, all of it against the request budget the live poll's own
 * comment exists to protect. StatusContext has skipped hidden ticks all along.
 */
describe("the node card's poll", () => {
    // Without the comments, which is how the sibling suites read a source for
    // this: the paragraph above the effect explains the skip in prose, so
    // /document\.hidden/ matched the explanation whether or not the code did it.
    const card = withoutJsComments(readSource("client/src/pages/Nodes/components/NodeContainer/NodeContainer.jsx"));

    // Inside the interval callback, not merely somewhere in the file. Moved onto
    // the mount load instead it would still match a looser pattern while polling
    // a hidden tab exactly as hard as before.
    it("skips a tick while the tab is hidden", () => {
        assert.match(card, /setInterval\(\(\) => \{\s*if \(!document\.hidden\) load\(\);\s*\}/,
            "the card polls a background tab as hard as a visible one");
    });

    /**
     * And catches up the moment somebody looks.
     *
     * The skip alone leaves the card showing a pre-hide reading with no idea
     * how old it is: a node that went down while the tab was hidden is still
     * green on return, and switchNode is gated on nodeError, so a click
     * navigates the whole app to a node that is down. Chrome throttles
     * background timers, so the tick that would correct it can be a minute
     * away. Every sibling that skips hidden ticks pairs it with this listener -
     * StatusContext, StatusBarComponent and SpeedtestContext - and
     * StatusContext's own comment names the pairing as what makes the skip safe.
     */
    it("catches the card up when the tab comes back", () => {
        assert.match(card, /addEventListener\("visibilitychange"/,
            "a card hidden while its node went down stays green until the next tick");
        assert.match(card, /removeEventListener\("visibilitychange"/,
            "the listener outlives the card that registered it");
    });

    it("still polls on the interval it always did", () => {
        assert.match(card, /setInterval\([\s\S]{0,80}, POLL_INTERVAL_MS\)/,
            "the poll no longer runs on the shared interval");
        assert.match(card, /POLL_INTERVAL_MS = 10000/,
            "the interval the card polls on has changed");
    });

    // The first load is not a tick: opening the page has to fill the card in
    // whether or not anything has changed since.
    it("still loads once when it mounts", () => {
        const effect = card.slice(card.indexOf("useEffect(() => {", card.indexOf("const load =") - 200));

        assert.match(effect.slice(0, effect.indexOf("setInterval")), /\bload\(\);/,
            "the card no longer loads until the first interval elapses");
    });
});
