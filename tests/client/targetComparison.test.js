import { act, cleanup, createElement as h, render, settle, window } from "../helpers/renderHarness.js";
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
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");

const read = (file) => readSource(path.join(ROOT, "client", "src", file));

const statistics = read("pages/Statistics/Statistics.jsx");
const card = read("pages/Statistics/charts/TargetCompareChart/TargetCompareChart.jsx");
const table = read("pages/Statistics/charts/TargetCompareChart/TargetCompareTable.jsx");
const cardStyles = read("pages/Statistics/charts/TargetCompareChart/styles.sass");
const english = JSON.parse(fs.readFileSync(
    path.join(ROOT, "client", "public", "assets", "locales", "en.json"), "utf8"));

const TARGETS = [{id: 1, name: "Alpha"}, {id: 2, name: "Beta"}, {id: 3, name: "Gamma"}];
const RANGED = "range=7d&compare=1m";
const noop = () => {};
const result = (download = 71, total = 1) => ({
    tests: {total, failed: 0}, time: {}, download: {avg: download}, upload: {avg: 45}, ping: {avg: 25},
    labels: [], data: {ping: [], download: [], upload: []}, hourlyAverages: []
});
const reply = (body, status = 200) => new Response(JSON.stringify(body), {status});

const comparisonPage = async (t, {initialTargets = TARGETS, holdMain = false} = {}) => {
    const calls = {main: [], batch: []};
    const provider = {};
    t.after(async () => {
        cleanup();
        for (const {finish} of [...calls.main, ...calls.batch]) finish?.(reply(result()));
        await settle();
    });

    const log = console.error;
    t.mock.method(window.HTMLCanvasElement.prototype, "getContext", () => null);
    t.mock.method(Chart.prototype, "update", noop);
    t.mock.method(console, "error", (...args) => {
        if (args[0] !== "Failed to create chart: can't acquire context from the given item"
            && args[0] !== "Failed to load the target comparison:") log(...args);
    });
    t.mock.method(globalThis, "fetch", (input, {signal} = {}) => {
        const url = new URL(input, window.location.href);
        if (!url.pathname.endsWith("/speedtests/statistics/")) return Promise.resolve(reply([]));
        const request = {url, signal};
        if (url.searchParams.has("targets")) {
            calls.batch.push(request);
            return new Promise(finish => { request.finish = finish; });
        }

        calls.main.push(request);
        return holdMain ? new Promise(finish => { request.finish = finish; }) : Promise.resolve(reply(result()));
    });

    const Driver = () => {
        const [targets, setTargets] = useState(initialTargets);
        const [node, setNode] = useState(0);
        const [historyRevision, setHistory] = useState(0);
        [, provider.params] = useSearchParams();
        Object.assign(provider, {targets: setTargets, node: setNode, history: setHistory});
        const layers = [
            [ConfigContext.Provider, [{viewMode: false}, noop]],
            [NodeContext.Provider, [[], noop, node]],
            [PreferencesContext.Provider, [{}, noop]],
            [SpeedtestContext.Provider, {historyRevision, speedtests: [], updateTests: noop}],
            [StatusContext.Provider, [{}, noop, noop]],
            [TargetsContext.Provider, {targets, selectedTarget: null, pageTargetFor: () => null,
                selectionFor: () => ({})}]
        ];
        return layers.reduceRight((inner, [Provider, value]) => h(Provider, {value}, inner),
            h(AlertProvider, {}, h(Statistics)));
    };

    const {container} = render(h(MemoryRouter, {initialEntries: [`/?${RANGED}`]}, h(Driver)));
    await settle(80);
    await settle(200);
    await settle();
    return {calls, container,
        change: async (key, value) => { act(() => provider[key](value)); await settle(); },
        fill: async (call, body, status) => { call.finish(reply(body, status)); await settle(); },
        rows: () => [...container.querySelectorAll(".target-compare-table tbody tr")],
        unavailable: () => [...container.querySelectorAll(".target-compare-unavailable")]
            .map(cell => cell.parentElement.querySelector("th").textContent)};
};

/**
 * Execute the actual request and render glue where a source pin cannot tell
 * which scope wins. Pure chart math and the layout retain their own checks.
 */
describe("the comparison panels on the statistics page", () => {
    /**
     * Two gates, and they are different questions. One target has nothing to
     * compare - the chips' own gate. A chip narrows the page to a single
     * target, at which point every panel above is about that one, and a
     * comparison of all of them here is the only thing on screen contradicting
     * the filter the reader just set.
     */
    it("draws them only with two targets to compare, and only unnarrowed", () => {
        assert.match(statistics, /\{targets\.length >= 2 && targetFilter == null && \(/,
            "a single-target instance grew a comparison of one, or a chip no longer hides it");
    });

    it("skips a one-target batch and eagerly compares multiple targets in one request", async (t) => {
        const page = await comparisonPage(t, {initialTargets: TARGETS.slice(0, 1)});
        const {calls} = page;
        assert.equal(calls.main.length, 1, "a single target still needs the main statistics");
        assert.equal(calls.batch.length, 0, "one target has nothing to compare");
        const [main] = calls.main;
        assert.equal(main.url.searchParams.has("target"), false);

        // Updating the configured targets alone makes comparison useful. It
        // neither needs to reopen the main request nor wait for a chart click.
        await page.change("targets", TARGETS);
        assert.deepEqual(calls.main, [main]);
        assert.equal(calls.batch.length, 1);
        assert.equal(calls.batch[0].url.searchParams.get("targets"), "1,2,3");
        assert.equal(calls.batch[0].url.searchParams.has("target"), false);
    });

    it("replaces stale comparisons without invalidating the page's in-flight aggregation", async (t) => {
        const page = await comparisonPage(t, {initialTargets: TARGETS.slice(0, 2), holdMain: true});
        assert.equal(page.calls.main.length, 1);
        assert.equal(page.calls.batch.length, 1);
        const [old] = page.calls.batch;

        // The main query is unchanged, while the comparison begins a second
        // generation after the main request already took its own generation.
        await page.change("targets", TARGETS);
        assert.equal(page.calls.main.length, 1);
        assert.equal(page.calls.main[0].signal.aborted, false);
        assert.equal(page.calls.batch.length, 2);
        assert.equal(old.signal.aborted, true);
        await page.fill(page.calls.batch[1], {byTarget: {1: result(71), 2: result(72), 3: result(73)}});
        await page.fill(page.calls.main[0], result(40, 147));
        const total = [...page.container.querySelectorAll(".overview-items .panel-row")]
            .find(row => row.querySelector(".panel-row-title")?.textContent === "Total tests");
        assert.equal(total?.querySelector(".panel-row-value")?.textContent, "147",
            "comparison made the current aggregation stale");
        assert.match(page.rows()[0].querySelector("td").textContent, /^71(?:\s|$)/);

        // The fixture can still complete the old transport after it was
        // aborted; no previous-two-target data may paint over the new result.
        await page.fill(old, {byTarget: {1: result(18), 2: result(19)}});
        assert.equal(page.rows().length, 3);
        assert.match(page.rows()[0].querySelector("td").textContent, /^71(?:\s|$)/);
    });

    it("names a missing target and a failed request as unavailable, not empty or loading", async (t) => {
        const page = await comparisonPage(t, {initialTargets: TARGETS.slice(0, 2)});
        await page.fill(page.calls.batch[0], {byTarget: {1: result()}});
        assert.deepEqual(page.unavailable(), ["Beta"]);
        assert.match(page.rows()[1].textContent, /Couldn't load/);

        await page.change("params", "range=7d&compare=1y");
        assert.equal(page.calls.batch.length, 2);
        await page.fill(page.calls.batch[1], {message: "Temporary fixture failure"}, 502);
        assert.deepEqual(page.unavailable(), ["Alpha", "Beta"]);
        for (const row of page.rows()) assert.match(row.textContent, /Couldn't load/);
    });

    it("keys completed comparisons by request values, not new references or display names", async (t) => {
        const page = await comparisonPage(t, {initialTargets: TARGETS.slice(0, 2)});
        const answer = async () => page.fill(page.calls.batch.at(-1),
            {byTarget: {1: result(71), 2: result(72), 3: result(73)}});
        await answer();

        await page.change("targets", [{...TARGETS[0], name: "Renamed"}, TARGETS[1]]);
        await page.change("params", RANGED + "&unrelated=1");
        assert.equal(page.calls.batch.length, 1);
        assert.match(page.rows()[0].textContent, /Renamed/);

        await page.change("params", "range=7d&compare=1y");
        assert.equal(page.calls.batch.length, 2);
        assert.equal(page.calls.batch.at(-1).url.searchParams.get("compare"), "1y");
        assert.equal(page.rows().length, 0, "old offset values cannot be drawn for the new key");
        await answer();

        await page.change("params", "range=30d&compare=1y");
        assert.equal(page.calls.batch.length, 3);
        assert.notEqual(page.calls.batch[1].url.searchParams.get("from"), page.calls.batch[2].url.searchParams.get("from"));
        await answer();

        await page.change("node", 4);
        assert.equal(page.calls.batch.length, 4);
        assert.equal(page.calls.batch.at(-1).url.pathname, "/api/nodes/4/speedtests/statistics/");
        await answer();

        await page.change("targets", [TARGETS[1], TARGETS[2]]);
        assert.equal(page.calls.batch.length, 5);
        assert.equal(page.calls.batch.at(-1).url.searchParams.get("targets"), "2,3");
        await answer();

        await page.change("history", 1);
        assert.equal(page.calls.batch.length, 6);
        assert.equal(page.calls.batch.at(-1).url.href, page.calls.batch.at(-2).url.href);
        await answer();
    });

    /**
     * Every render site hands the payloads over only while the cache answers
     * for the shown key: a stale byId is the previous range's series wearing
     * this range's heading - the fault the page's own stale guard exists for,
     * and the Back button reaches it with a panel open.
     *
     * Resolved once rather than at each site. Four panels and two modal cases
     * each spelling the gate for themselves is six places for one of them to
     * forget it, which is how a gate written six times goes wrong.
     */
    it("hands the panels a payload only while the key still matches", () => {
        assert.match(statistics, /const compareStatsById = compareFresh \? compareStats\.byId : null;/,
            "the fresh-key gate is no longer resolved in one place");
        assert.doesNotMatch(statistics, /statsById=\{compareFresh \?/,
            "a render site spells the gate for itself instead of reading the resolved one");
    });

    // The modal is plain state and would outlive either gate: deleting targets
    // down to one left it standing over nothing, and pressing a chip under an
    // open panel left a comparison of every target over a page showing one.
    it("closes the panel when either gate closes under it", () => {
        assert.match(statistics,
            /if \(\(targets\.length < 2 \|\| targetFilter != null\) && TARGET_PANELS\.includes\(expandedChart\)\)/);
    });

    /**
     * The three overlays are charts and take the charts' treatment; the table
     * beside them is a grid and takes the wide one. They were one panel that
     * was neither, which is why it had a plot with a height nothing else on
     * the page needed.
     */
    it("gives the overlays the chart treatment and the table the wide one", () => {
        assert.match(statistics,
            /const FULL_HEIGHT_CHARTS = \[\.\.\.LINE_CHARTS, 'hourly', \.\.\.TARGET_COMPARE_CHARTS];/,
            "the overlays lost the full-height treatment, so the plot has no height in the modal");
        assert.match(statistics, /const WIDE_PANELS = \['latest', 'targets'];/,
            "the table lost its width, so it stacks into a 400px column");
    });

    /**
     * The metric is read off the panel's own name rather than written a second
     * time beside it. Three modal cases each naming their metric again is
     * three chances for one to draw the chart next to it.
     */
    it("takes each overlay's metric from the panel it is", () => {
        assert.match(statistics, /const metricOf = \(panel\) => panel\.slice\("targets"\.length\)\.toLowerCase\(\);/);
        assert.match(statistics, /metric=\{metricOf\(chartType\)}/,
            "the modal names its metric independently of the panel that opened it");

        for (const metric of ["ping", "download", "upload"])
            assert.match(statistics, new RegExp(`metric="${metric}"`),
                `no panel draws ${metric}`);
    });
});

describe("the overlay chart", () => {
    /**
     * Every target at the hovered instant, which is what putting them on one
     * plot is for - a tooltip naming one line makes the reader hover three
     * times and hold two numbers in their head.
     *
     * A mode of this chart's own, because none of chart.js's three fits - see
     * nearestPerDataset, which records each attempt against the real page.
     *
     * All three were tried. `nearest` answers with a single point, by
     * construction. `index` needs every dataset to share a label array, and
     * laying them onto one timeline still failed: a round tests its targets
     * seconds apart, so they land on adjacent entries and the tooltip named one
     * target per entry. `x` collects the points within a
     * few pixels of the cursor - the point's radius plus its hit radius, under
     * two pixels on a week of five-minute tests - and hovering produced no
     * tooltip at all, which is why the shared timeline is not optional here.
     *
     * The axis is stated so a later default added to the shared builder cannot
     * silently retarget this chart.
     */
    it("names every target at the hovered instant", () => {
        assert.match(card, /options\.interaction = \{mode: COMPARE_HOVER_MODE, axis: "x", intersect: false\};/,
            "the tooltip is back to naming a single line, so the overlay cannot be read across");
        assert.match(card, /Interaction\.modes\[COMPARE_HOVER_MODE\] =/,
            "the mode is named but never registered, so chart.js falls back to its default");
        assert.match(card, /nearestPerDataset\(datasets, position\.x, HOVER_TOLERANCE_PX\)/,
            "the registered mode no longer asks each target for its own nearest reading");
    });

    /**
     * The tolerance is a pixel distance and says so. In seconds it would be a
     * claim about the data - "these two readings are the same moment" - where
     * what is actually being answered is "these two are under the cursor",
     * which changes with the zoom and not with the tests.
     */
    it("measures the cursor's reach in pixels", () => {
        assert.match(card, /const HOVER_TOLERANCE_PX = \d+;/,
            "the hover reach is unnamed or is no longer stated in pixels");
    });

    /**
     * And only the targets that measured there. A dataset can carry a null of
     * its own - a test that failed - and an entry naming a target with an
     * empty figure beside it reads as "measured nothing" rather than "was not
     * measured".
     */
    it("leaves out a target that has no reading there", () => {
        assert.match(card, /options\.plugins\.tooltip\.filter = \(item\) => item\.parsed\?\.y !== null/,
            "a target with no reading at the hovered instant is listed with a blank figure");
    });

    it("titles the tooltip from the point's own instant", () => {
        assert.match(card, /new Date\(items\[0\]\.parsed\.x\)/,
            "the tooltip title indexes a shared label array that names another series' instant");
    });

    // A TARGET may be named exactly what the failed-test dataset is called -
    // operator free text - and must be neither reprinted as a failure nor
    // hidden from the legend.
    it("carries no failed-test branch and no legend filter", () => {
        assert.doesNotMatch(card, /statistics\.failed_test/,
            "a target named like the failure dataset has its readings reprinted as failures");
        assert.match(card, /filter: undefined/,
            "the stock legend filter hides a target wearing the failure dataset's name");
    });

    /**
     * The two density knobs read different inputs on purpose: marker size is
     * how many points are DRAWN on the whole canvas, tension is one line's
     * own spacing. One count for both drew the same data two ways depending
     * on how many neighbours it had.
     */
    it("sizes markers by the drawn total and tension by the longest series", () => {
        assert.match(card, /pointStyleFor\(drawnPoints/,
            "marker density no longer follows the total the canvas actually draws");
        assert.match(card, /lineTensionFor\(longestSeries/,
            "tension no longer follows one line's own spacing");
    });

    it("colours a line from the same token as its chip dot", () => {
        assert.match(card, /themeColors\[targetSeriesToken\(one\.colourIndex\)\]/,
            "the canvas colour left the cycle the dots draw from");
    });

    it("draws lines only - no fills to bury each other under", () => {
        assert.match(card, /backgroundColor: "transparent",\s*fill: false/);
    });

    /**
     * And it is one of the page's charts rather than a card of its own kind:
     * the same container, header and body the ping and speed charts use, which
     * is what makes the six size, scroll and expand identically instead of
     * nearly so.
     */
    it("draws in the same container as the charts it sits beside", () => {
        assert.match(card, /className="chart-container target-compare-chart"/,
            "the overlay went back to a container of its own, which sizes unlike the row it joins");
        assert.match(card, /import "@\/pages\/Statistics\/charts\/SpeedChart\/styles\.sass";/,
            "the shared chart container is never imported, so the class resolves to nothing on its own");
        assert.doesNotMatch(card, /SegmentedControl/,
            "the metric switcher is back, so two thirds of the comparison is behind a click again");
    });

    // Every state says which metric it is about. A card that has not decided
    // what it is yet cannot be found by somebody looking for one of the three.
    it("names its metric while loading and while empty", () => {
        const heading = card.slice(card.indexOf('className="chart-header"'));

        assert.match(heading, /t\(METRIC_TITLES\[metric]\)/,
            "the heading no longer names the metric this instance draws");
        assert.match(card, /if \(!fresh \|\| outcome\.state === "loading"\)/,
            "the loading line replaces the whole chart, heading and all");
    });
});

describe("the comparison table", () => {
    it("prints every figure through the shared formatters", () => {
        assert.match(table, /formatLatencyWithUnit\(row\.ping, t\("latest\.ping_unit"\)\)/,
            "the latency cell prints the stored decimals raw");
        assert.match(table, /formatPercent\(row\.failureRate\)/,
            "the failure cell glues its % by hand");
        assert.match(table, /formatWithUnit\(\s*expanded \? convertSpeed\(mbps, preferences\) : wholeSpeed\(mbps, preferences\), speedUnit\)/,
            "the speed cells left the value cards' precision rule");
    });

    // A failed fetch is not a line that answered with nothing - it must not
    // wear the honest N/A of an empty range.
    it("says when a target's figures could not be loaded", () => {
        assert.match(table, /row\.unavailable \? \(/);
        assert.match(table, /statistics\.targets\.unavailable/);
    });

    /**
     * The failure rate has no series anywhere, so this panel is the only place
     * it is stated. Living inside one metric's expansion would have hidden it
     * behind a chart that says nothing about it.
     */
    it("stands beside the charts rather than inside one of them", () => {
        assert.match(table, /<StatisticContainer title=\{t\("statistics\.targets\.title"\)} size="wide"/,
            "the table is no longer its own panel");
        assert.match(table, /statistics\.targets\.failure_rate/,
            "the only statement of the failure rate on the page is gone");
    });
});

describe("the panels' stylesheet", () => {
    /**
     * The table is the only content of a full-width panel, so its columns
     * share that width. Without a fixed layout they take their content's width
     * instead, and five columns of short figures drew themselves in the first
     * third of a very wide box with two thirds of it empty beside them.
     */
    it("spreads the table across the panel it fills", () => {
        const rules = cardStyles.slice(cardStyles.indexOf(".target-compare-table"));

        assert.match(rules, /width: 100%/);
        assert.match(rules, /table-layout: fixed/,
            "the columns size to their content again, so the table huddles at the left of a wide panel");
    });

    /**
     * The plot's height comes from the shared .chart-body now. The block that
     * used to state it here was four tiers of min-height for a wrapper only
     * this card had, kept in step with .modal-body-chart's own four by hand.
     */
    it("leaves the plot's height to the container it borrows", () => {
        assert.doesNotMatch(cardStyles, /target-compare-plot/,
            "the private plot wrapper is back, with a second set of height tiers to keep in step");
        assert.doesNotMatch(cardStyles, /\.stats-content/,
            "a height on .stats-content loses to the modal's own reset by import order");
    });

    // Under the figure, not beside it - four nowrap annotations is 240px this
    // table does not have, and AverageChart answered the same question first.
    it("stacks the delta under its figure", () => {
        assert.match(cardStyles, /tbody td \.stat-delta/,
            "the deltas widen every column of the table instead of stacking");
    });

    /**
     * The rules between the rows are separators, and the last row has nothing
     * under it to be separated from - so the line there is an edge drawn
     * inside an edge, a second border a few pixels above the panel's own.
     */
    it("draws no rule under the last row", () => {
        const rows = cardStyles.slice(cardStyles.indexOf("tbody tr"));

        assert.match(rows, /&:last-child\s*\n\s*border-bottom: none/,
            "the bottom row keeps its separator, which reads as a line above the panel's edge");
    });

    /**
     * And the panel is as tall as the table in it.
     *
     * Every card takes a 14rem floor from .stats-content, which is there so
     * that the small value cards do not look cramped beside their taller
     * line-mates. This one shares no row with anything - it is the full-width
     * card at the bottom - so the floor buys it nothing and simply left three
     * target rows sitting in a box with six rems of air under them.
     *
     * Written where the page's shape is decided rather than in the container's
     * own stylesheet, which says in as many words that the reflow belongs
     * here.
     */
    it("lets the table's panel size to its rows", () => {
        const page = readSource(path.join(ROOT, "client", "src", "pages", "Statistics", "styles.sass"));

        assert.match(page, /> \.container-wide \.stats-content\s*\n\s*min-height: 0/,
            "the comparison table keeps the 14rem floor meant for cards that share a row");
    });
});

describe("the panels' strings", () => {
    it("names the panel and each of its three charts", () => {
        for (const key of ["title", "failure_rate", "empty", "unavailable"])
            assert.equal(typeof english.statistics.targets[key], "string",
                `statistics.targets.${key} is missing`);

        for (const metric of ["ping", "download", "upload"])
            assert.equal(typeof english.statistics.targets.chart[metric], "string",
                `statistics.targets.chart.${metric} is missing`);
    });

    /**
     * And the two the redesign left nothing to render are gone rather than
     * left behind: `metric` labelled the switcher that chose between the three
     * charts, and `open_hint` was the invitation that stood where the figures
     * now are.
     */
    it("keeps no string for the switcher or the invitation", () => {
        for (const key of ["metric", "open_hint"])
            assert.equal(english.statistics.targets[key], undefined,
                `statistics.targets.${key} outlived what rendered it`);
    });
});

/**
 * The deltas beside each target's figures, and the window they are read
 * against. The request asks for each target's OWN previous window, so a row
 * compares against its line a week ago rather than against the page's mixture
 * of every target.
 */
describe("the comparison table's deltas", () => {
    it("asks for the same comparison window as the page, and neither does so for all time", async (t) => {
        const page = await comparisonPage(t);
        const [main] = page.calls.main;
        const [batch] = page.calls.batch;
        const bounds = call => ["from", "to", "compare"].map(key => call.url.searchParams.get(key));
        assert.deepEqual(bounds(batch), bounds(main));
        assert.ok(bounds(main).every(Boolean));
        assert.equal(main.url.searchParams.get("compare"), "1m");
        await page.fill(batch, {byTarget: {1: result(), 2: result(), 3: result()}});
        await page.change("params", "range=all&compare=1m");
        assert.equal(page.calls.main.length, 2);
        assert.equal(page.calls.batch.length, 2);
        const allTime = [page.calls.main[1], page.calls.batch[1]];
        // The all-time sentinel takes precedence over compatibility dates,
        // but it has no preceding window either caller should request.
        assert.deepEqual(bounds(allTime[0]), bounds(allTime[1]));
        for (const call of allTime) {
            assert.equal(call.url.searchParams.get("range"), "all");
            assert.equal(call.url.searchParams.has("compare"), false);
        }
    });

    it("annotates every figure, each in its own direction", () => {
        assert.equal((table.match(/<Delta /g) ?? []).length, 4,
            "a figure lost its delta, or grew a second");
        assert.match(table, /previous=\{row\.previous\?\.download\}\s*higherIsBetter=\{true\}/);
        assert.match(table, /previous=\{row\.previous\?\.upload\}\s*higherIsBetter=\{true\}/);
        assert.match(table, /previous=\{row\.previous\?\.ping\}\s*higherIsBetter=\{false\}/,
            "more latency became good news");
        assert.match(table, /previous=\{row\.previous\?\.failureRate\}\s*higherIsBetter=\{false\} mode="absolute" unit="%"/,
            "the failure rate is compared as a percentage of a percentage - 5% to 7% is +2 points, not +40%");
    });

    /**
     * The raw averages on both sides, never the printed ones: a delta taken
     * from speed() would change with the reader's unit preference and differ
     * between the collapsed card and the expanded modal, which is exactly
     * what the shared printer exists to prevent. The accepted edge, stated:
     * two figures that both print "900" can carry an arrow between them.
     */
    it("compares the measurements rather than their printed form", () => {
        assert.doesNotMatch(table, /<Delta current=\{speed\(/,
            "the delta reads the printed figure, so it moves with the unit preference");
        assert.doesNotMatch(table, /<Delta[^/]*current=\{formatLatencyWithUnit/);
        assert.match(table, /<Delta current=\{row\.download\}/);
    });
});
