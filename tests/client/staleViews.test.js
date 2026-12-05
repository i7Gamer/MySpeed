import { act, cleanup, click, createElement as h, render, settle, window } from "../helpers/renderHarness.js";
import { Chart } from "chart.js";
import { useState } from "react";
import { MemoryRouter, useSearchParams } from "react-router-dom";
import { Statistics } from "@/pages/Statistics/Statistics";
import { AlertProvider } from "@/common/contexts/Alert";
import { ConfigContext } from "@/common/contexts/Config";
import { NodeContext } from "@/common/contexts/Node";
import { PreferencesContext } from "@/common/contexts/Preferences";
import { SpeedtestContext } from "@/common/contexts/Speedtests";
import { StatusContext } from "@/common/contexts/Status";
import { TargetsContext } from "@/common/contexts/Targets";
import { readSource } from "../helpers/source.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLIENT_SRC = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "client", "src");

const read = (file) => readSource(path.join(CLIENT_SRC, file));

// These files explain the bugs below in their own comments, which would
// otherwise satisfy the very patterns that are supposed to be gone.
const code = (file) => read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/**
 * Four views that kept showing something that was no longer true.
 *
 * The source checks pin the mechanisms, not layout. The detail-chart
 * checks mount the page so a visible marker can prove which payload won.
 */

/**
 * A range switch during any in-flight fetch was dropped outright.
 *
 * loadInitialTests opened with `if (loadingRef.current) return;`, and that ref
 * is shared with loadMoreTests - so clicking a preset while a page was loading
 * discarded the new query with nothing to retry it. The response already in
 * flight then wrote the *old* query's rows into state and left the cursor
 * pointing into that result set, so the list went on mixing two queries.
 */
describe("the speedtest list supersedes rather than drops a query", () => {
    const context = code("common/contexts/Speedtests/SpeedtestContext.jsx");

    it("no longer abandons a load because another fetch is running", () => {
        assert.doesNotMatch(context, /if \(loadingRef\.current\) return;/,
            "a range or node switch is still discarded while a fetch is in flight");
    });

    it("marks earlier requests stale instead", () => {
        assert.match(context, /requestGeneration/,
            "nothing tells a superseded response not to write its rows");
    });

    // A page fetched for the previous range must not be merged into the new
    // list, and its cursor must not become the new cursor.
    it("discards a page that landed after the query changed", () => {
        const loadMore = context.slice(context.indexOf("const loadMoreTests"));

        assert.match(loadMore.slice(0, loadMore.indexOf("const refreshTests")),
            /generation !== requestGeneration\.current/,
            "a page load still settles against whatever query is current");
    });

    /**
     * The refresh needs the guard too, and more than the others do. Test ids
     * are per-instance, so a poll that was in flight when the node changed
     * comes back with another instance's rows: overlapping the new node's list
     * by id they are merged into it, overlapping none of it they replace it.
     */
    it("discards a refresh that landed after the query changed", () => {
        const refresh = context.slice(context.indexOf("const refreshTests"));

        assert.match(refresh.slice(0, refresh.indexOf("const deleteTest")),
            /generation !== requestGeneration\.current/,
            "a refresh still settles against whatever node or range is current");
    });

    /**
     * A node switch drops the rows before it asks for the new ones, not merely
     * when they arrive. Test and target ids are both per-instance, and
     * TargetsContext refills its byId map for the new node while the old rows
     * are still on screen - so for the length of the fetch, every visible row
     * was labelled and graded against another instance's targets that happen
     * to share its targetId numbers.
     */
    it("drops the previous node's rows before fetching the new one's", () => {
        assert.match(context, /lastNodeRef\.current !== currentNode/,
            "a node switch leaves the previous node's rows on screen until the answer lands");

        const effect = context.slice(context.indexOf("lastNodeRef.current !== currentNode"));
        assert.match(effect.slice(0, effect.indexOf("loadInitialTests();")), /setSpeedtests\(\[]\)/,
            "the switch is noticed but the rows are kept anyway");
    });

    /**
     * A page fetch and a refresh share the request generation - the refresh
     * reads it without bumping, because a poll is not a new query, only more of
     * the one on screen. But when the refresh *replaces* the list wholesale (see
     * applyRefresh's `replaced`), a loadMoreTests page already in flight passes
     * its generation guard and folds a now-swapped-away history back in, then
     * rewinds the cursor into that dead set. So the replacement carries a second
     * counter, moved only on that branch and rechecked by the page load - the
     * generation itself is left alone, so the loads keep owning their loading
     * flags.
     */
    it("makes a page load recheck a replace counter before it folds a page in", () => {
        const loadMore = context.slice(context.indexOf("const loadMoreTests"),
            context.indexOf("const refreshTests"));

        assert.match(loadMore, /replaceGeneration !== replaceGenerationRef\.current/,
            "an in-flight page still settles into a list a replacing refresh has already swapped");
    });

    /**
     * And the retry a failed page arms has to ask about the same swap. The
     * timer body re-checked only requestGeneration - which a replacing refresh
     * deliberately does not bump - so a refresh landing inside the backoff
     * window had its finished list told it had more pages: a spinner in place
     * of "no more tests", and one page request against a query that answers
     * nothing. The comment beside the timer records closing exactly this
     * fault; it had come back in through the other counter.
     */
    it("keeps a stale retry from reviving paging on a swapped list", () => {
        const loadMore = context.slice(context.indexOf("const loadMoreTests"),
            context.indexOf("const refreshTests"));
        const timer = loadMore.slice(loadMore.indexOf("retryTimerRef.current = setTimeout"));

        assert.notEqual(timer.indexOf("setTimeout"), -1, "the failed page no longer arms a retry");
        assert.match(timer, /replaceGeneration === replaceGenerationRef\.current/,
            "the retry timer re-enables paging on a list a refresh has already finished");
    });

    /**
     * And the failure path asks the same two questions the success path does,
     * before it touches anything. The catch's early return checked only
     * requestGeneration - which a replacing refresh deliberately leaves alone -
     * so a stale page's rejection fell through to setHasMore(false) on the
     * freshly swapped list. The retry used to undo that by accident three
     * seconds later; with the timer now correctly refusing stale fires, the
     * new list stayed at "no more tests" under a full page until the next
     * node or range switch. A page that belongs to a replaced list has nothing
     * to say about the one that replaced it - not hasMore, not the retry.
     */
    it("lets a stale page's failure touch nothing", () => {
        const loadMore = context.slice(context.indexOf("const loadMoreTests"),
            context.indexOf("const refreshTests"));
        const rejection = loadMore.slice(loadMore.indexOf("} catch"));
        const bail = rejection.slice(0, rejection.indexOf("setHasMore(false)"));

        assert.notEqual(rejection.indexOf("setHasMore(false)"), -1,
            "a failed page no longer stops the paging it belongs to");
        assert.match(bail, /replaceGeneration !== replaceGenerationRef\.current/,
            "a stale page's rejection still disables paging on the list that replaced it");
    });

    it("moves the replace counter only on the refresh's swap branch", () => {
        const refresh = context.slice(context.indexOf("const refreshTests"),
            context.indexOf("const deleteTest"));

        // The merge path returns before the wholesale-swap branch, so the bump
        // belongs after that return and nowhere before it.
        const mergeReturn = refresh.indexOf("return;", refresh.indexOf("if (!replaced)"));
        assert.notEqual(mergeReturn, -1, "the merge path no longer returns before the swap");

        assert.match(refresh.slice(mergeReturn),
            /replaceGenerationRef\.current\s*\+\+|\+\+\s*replaceGenerationRef\.current/,
            "a refresh that swaps the list leaves an in-flight page's guard passing");
        assert.doesNotMatch(refresh.slice(0, mergeReturn), /replaceGenerationRef/,
            "the merge path moves the replace counter too, so it is no longer the untouched merge path");
    });
});

/**
 * A node that recovers but has not recorded a test yet returned before the
 * line that clears the error, and every healthy branch of the card is gated on
 * `!nodeError`. So once any poll had set one, the card stayed red on every
 * subsequent poll and switchNode refused to navigate - for PASSWORD_CHANGED it
 * re-prompted for a password that was already correct, indefinitely.
 */
describe("the node card clears a stale error", () => {
    const card = code("pages/Nodes/components/NodeContainer/NodeContainer.jsx");

    it("clears the error before reporting that tests are pending", () => {
        const pending = card.slice(card.indexOf("tests[0] === undefined"));

        assert.match(pending.slice(0, pending.indexOf("setNodeData")),
            /setNodeError\(undefined\)/,
            "a recovered node with no tests keeps whatever error the last poll set");
    });
});

/**
 * The statistics error branch was gated on `!deferredStatistics`, so after one
 * successful load it could never fire again. A later failure fell straight
 * through and rendered the *previous* range's numbers under the new range's
 * heading - and OverviewChart divides them by the new range's day count, so the
 * heading and the density disagreed with nothing to say why.
 */
describe("the statistics page does not show the previous range's numbers", () => {
    const statistics = code("pages/Statistics/Statistics.jsx");

    it("renders the error whenever a load failed", () => {
        assert.doesNotMatch(statistics, /loadError && !deferredStatistics/,
            "the error branch is still unreachable once anything has loaded");
        assert.match(statistics, /if \(loadError\)/);
    });

    it("still clears the error when a load succeeds", () => {
        assert.match(statistics, /setLoadError\(null\)/);
    });


});

/**
 * The provider dialog resynced only three of its five fields when it opened.
 * serverId and the custom endpoint lived in an effect keyed on [provider,
 * config], and closing without saving changes neither - so an abandoned edit
 * survived, was shown on reopen as though it were stored, and was written on
 * the next unrelated save because it differed from what is stored. The dialog
 * is the target editor now; the disease and its cure moved with it.
 */
describe("the provider dialog resyncs every field it edits", () => {
    const dialog = code("common/components/TargetsDialog/TargetEditor.jsx");
    // The call, not the import above it.
    const onOpen = dialog.slice(dialog.indexOf("useSyncOnOpen(open"));
    const syncBody = onOpen.slice(0, onOpen.indexOf("});"));

    it("seeds the server id when it opens", () => {
        assert.match(syncBody, /setServerId\(/, "an abandoned server id survives the dialog closing");
    });

    it("seeds the custom URL when it opens", () => {
        assert.match(syncBody, /setEndpoint\(/, "an abandoned custom URL survives the dialog closing");
    });

    // Switching provider inside the dialog still has to re-read that provider's
    // stored server - but on the provider alone, not on the row prop or the
    // whole config.
    it("does not re-run its provider effect on every config change", () => {
        assert.doesNotMatch(dialog, /\}, \[provider, (config|target)\]\)/,
            "the field effect still keys on more than the provider, which is what made an edit look stored");
    });
});

/**
 * The one provider whose fetch had no generation guard left. Status, Node,
 * Targets and the speedtest list all mark a superseded request stale;
 * reloadConfig wrote whatever answered, in arrival order - so switching nodes
 * twice quickly, or a save's reload racing a node switch, could leave the
 * whole app reading another node's configuration until something reloaded it.
 */
describe("the config provider drops an answer for a config it has left", () => {
    const context = code("common/contexts/Config/ConfigContext.jsx");
    const reload = context.slice(context.indexOf("const reloadConfig"),
        context.indexOf("const checkConfig"));

    it("marks each request with a generation", () => {
        assert.match(reload, /const generation = \+\+requestGeneration\.current/,
            "nothing tells a superseded config response not to write itself");
    });

    it("drops a superseded answer instead of storing it", () => {
        assert.match(reload, /if \(superseded\(\)\) return/,
            "the slower, older response lands last and wins");
    });

    // The failure path steers navigation and dialogs; a stale failure must
    // not redirect the visitor away from a node that answered fine. Anchored
    // on the *last* .catch: the first one in this chain is the body-parse
    // fallback inside the 401 branch, and sliced from there the assertion
    // matched the then-side guard and pinned nothing about the catch.
    it("drops a superseded failure too", () => {
        const failure = reload.slice(reload.lastIndexOf(".catch("));

        assert.match(failure, /if \(superseded\(\)\) return;/,
            "a stale failure still raises the error dialog over a working node");
    });
});

/**
 * Keep a real expanded chart open while changing the inputs it reads. The
 * downsampling note labels the actual payload drawn in the modal; giving the
 * summary and detail different counts distinguishes a stale curve from a
 * loading message that merely says the new request started.
 */
describe("the high-resolution chart follows the request that owns it", () => {
    const noop = () => {};
    const EMPTY_TARGETS = {targets: [], selectedTarget: null, pageTargetFor: () => null, selectionFor: () => ({})};
    const SUMMARY_POINTS = 10;
    const DETAIL_POINTS = 111;
    const NEXT_POINTS = 222;
    const reply = (value) => new Response(JSON.stringify(value));
    const payload = (points) => ({
        tests: {total: 1, failed: 0}, time: {}, download: {}, upload: {}, ping: {},
        labels: [], data: {ping: [], download: [], upload: []}, hourlyAverages: [],
        downsampled: true, dataPoints: points, rawDataPoints: 500
    });

    const probe = async (t) => {
        const main = [], details = [];
        const controls = {};
        t.after(async () => {
            cleanup();
            for (const {finish} of details) finish(reply(payload(SUMMARY_POINTS)));
            await settle();
        });

        const log = console.error;
        t.mock.method(window.HTMLCanvasElement.prototype, "getContext", () => null);
        t.mock.method(Chart.prototype, "update", noop);
        t.mock.method(console, "error", (...args) => {
            if (args[0] !== "Failed to create chart: can't acquire context from the given item") log(...args);
        });
        t.mock.method(globalThis, "fetch", (input, {signal} = {}) => {
            const url = new URL(input, window.location.href);
            if (!url.pathname.endsWith("/speedtests/statistics/")) return Promise.resolve(reply([]));
            if (url.searchParams.has("points")) {
                // Deliberately allow a sent response to resolve after abort.
                return new Promise(finish => details.push({url, signal, finish}));
            }
            main.push(url);
            return Promise.resolve(reply(payload(SUMMARY_POINTS)));
        });

        const Driver = () => {
            const [node, changeNode] = useState(0);
            [, controls.params] = useSearchParams();
            controls.node = changeNode;
            const layers = [
                [ConfigContext.Provider, [{viewMode: false}, noop]],
                [NodeContext.Provider, [[], noop, node]],
                [PreferencesContext.Provider, [{fullChartDetail: true}, noop]],
                [SpeedtestContext.Provider, {historyRevision: 0, speedtests: [], updateTests: noop}],
                [StatusContext.Provider, [{}, noop, noop]],
                [TargetsContext.Provider, EMPTY_TARGETS]
            ];
            return layers.reduceRight((inner, [Provider, value]) => h(Provider, {value}, inner),
                h(AlertProvider, {}, h(Statistics)));
        };

        const {container} = render(h(MemoryRouter, {initialEntries: ["/?range=7d&compare=1m"]}, h(Driver)));
        await settle(80);
        await settle(200);
        await settle();
        const download = [...container.querySelectorAll(".chart-container[role=button]")]
            .find(chart => chart.querySelector(".chart-title")?.textContent.includes("Download"));
        assert.ok(download);
        click(download);
        await settle();
        assert.equal(details.length, 1);
        return {main, details,
            setNode: async (node) => { act(() => controls.node(node)); await settle(); },
            select: async (query) => { act(() => controls.params(query)); await settle(); },
            give: async (index, points) => { details[index].finish(reply(payload(points))); await settle(); },
            note: () => window.document.querySelector('[role="dialog"] .chart-downsample-note')?.textContent ?? ""};
    };

    it("pulls the detail series from the new node, not the previous one", async (t) => {
        const page = await probe(t);
        await page.give(0, DETAIL_POINTS);
        assert.match(page.note(), /showing 111 of 500/);
        await page.setNode(8);
        assert.equal(page.details[0].signal.aborted, true);
        assert.equal(page.details.length, 2);
        assert.equal(page.details[1].url.pathname, "/api/nodes/8/speedtests/statistics/");
        assert.equal(page.main.at(-1).pathname, page.details[1].url.pathname);
        assert.match(page.note(), /showing 10 of 500/, "pending detail must keep only the summary");
        await page.give(1, NEXT_POINTS);
        assert.match(page.note(), /showing 222 of 500/);
    });

    it("removes the previous range's detail when a new request is issued", async (t) => {
        const page = await probe(t);
        await page.give(0, DETAIL_POINTS);
        assert.match(page.note(), /showing 111 of 500/);
        await page.select("range=30d&compare=1m");
        assert.equal(page.details.length, 2);
        assert.equal(page.details[0].signal.aborted, true);
        assert.notEqual(page.details[0].url.searchParams.get("from"), page.details[1].url.searchParams.get("from"));
        assert.match(page.note(), /showing 10 of 500/);
        await page.give(1, NEXT_POINTS);
        assert.match(page.note(), /showing 222 of 500/);
    });

    it("keeps an identical detail request when the comparison parameter changes", async (t) => {
        const page = await probe(t);
        await page.select("range=7d&compare=1y");
        assert.equal(page.main.at(-1).searchParams.get("compare"), "1y");
        assert.equal(page.details.length, 1);
        assert.equal(page.details[0].signal.aborted, false);
        await page.give(0, DETAIL_POINTS);
        assert.match(page.note(), /showing 111 of 500/);
    });
});
