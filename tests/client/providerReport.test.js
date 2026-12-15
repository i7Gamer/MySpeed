import {afterEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import {JSDOM} from "jsdom";
import {act, cleanup, click, createElement, focus, focused, render, settle, window} from "../helpers/renderHarness.js";
import {Chart} from "chart.js";
import {useContext} from "react";
import {MemoryRouter, useSearchParams} from "react-router-dom";
import {ConfigContext} from "@/common/contexts/Config";
import {NodeContext} from "@/common/contexts/Node";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {StatusContext} from "@/common/contexts/Status";
import {SpeedtestContext} from "@/common/contexts/Speedtests";
import {TargetsContext, TargetsProvider} from "@/common/contexts/Targets";
import {ThemeContext} from "@/common/contexts/Theme";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {Statistics} from "@/pages/Statistics/Statistics";
import {compile} from "../helpers/sass.mjs";
import {AlertProvider} from "@/common/contexts/Alert";
import ExportButton from "@/common/components/ExportButton";
import {openProviderReport, ProviderReport} from "@/pages/Statistics/components/ProviderReport";
import {reportFor} from "@/pages/Statistics/components/providerReportData";
import {formatDay} from "@/common/utils/FormatUtil";
import {buildStatistics, columnsOf} from "../../server/util/statistics.js";

afterEach(cleanup);

// The clocks change during this range in Europe/Zurich. As on Statistics,
// both endpoints are calendar days, not a day count multiplied by 24 hours.
const from = new Date(2026, 2, 28);
const endDay = new Date(2026, 2, 30);
const to = new Date(2026, 2, 30, 23, 59, 59, 999);
const dateRange = {from, to: endDay};
const target = {id: 7, name: "internal.example.test", url: "https://private.test/fixture"};
const selected = {dateRange, targets: [target, {id: 22}], confirmedTarget: 7, targetFilter: 7};
const limitsFor = () => ({download: 100, upload: 50, ping: 10});
const row = (created, fields = {}) => ({
    targetId: 7, created, download: 75, upload: 50, ping: 12.9, error: null, ...fields
});
const entries = [
    row(from), row(new Date(2026, 2, 29), {download: 65, ping: 13}),
    row(to, {error: "192.0.2.19 private.test synthetic diagnostic", provider: "fixture-provider"})
];

// Use the real aggregators and target population, with only the response
// envelope and Statistics' own request tag added here.
const payload = (rows = entries, limits = limitsFor) => ({
    ...buildStatistics(rows, {from, to}, {limitsFor: limits, maxPoints: 50}),
    dateRange: {from: from.toISOString(), to: to.toISOString()},
    targetIds: columnsOf(rows).targetIds(),
    targetLimits: limits?.(7),
    askedCompare: true
});

const snapshot = (stats) => render(createElement(ProviderReport, {report: reportFor(stats, selected)}))
    .container.querySelector("main").textContent;

describe("provider report scope and statistics agreement", () => {
    it("preserves exact boundaries and uses successes, not all tests, for target attainment", () => {
        const stats = payload();
        const report = reportFor(stats, selected);
        assert.deepEqual(report, {
            from: +from, to: +to, allTime: false, target: 7, total: 3, failed: 1, dated: 3,
            gap: stats.reliability.largestGap.seconds, download: 70, upload: 50, ping: 12.95,
            downloadTarget: 100, uploadTarget: 50, pingTarget: 10, met: 1, measured: 2
        });
        assert.equal(report.met, stats.targetMet.met);
        assert.equal(report.measured, stats.targetMet.measured);
        const text = snapshot(stats);
        assert.ok(text.includes(formatDay(from) + " – " + formatDay(to)));
        assert.match(text, /Target met1 \/ 2 · 50%Target missed1 \/ 2 · 50%/);
        assert.match(text, /Failed tests1 · 33\.3/);
        assert.match(text, /75%.*130%/);
    });

    it("uses authoritative limits only, and refuses stale local optima or malformed snapshots", () => {
        const live = {...selected, gradeLimits: {...limitsFor(), download: "100", secret: "fixture-password"}};
        const stats = payload();
        const report = reportFor(stats, live);
        assert.equal(report.downloadTarget, 100);
        assert.equal(report.met, 1);
        assert.equal(reportFor(stats, {...live, targetsCurrent: false}).error, "selection");
        for (const metric of ["download", "upload", "ping"]) {
            const gradeLimits = {...limitsFor(), [metric]: 500};
            assert.equal(reportFor(stats, {...live, gradeLimits}).error, "selection");
            for (const value of ["private.test", -1, 0, undefined, {}, Infinity]) {
                const targetLimits = {...limitsFor(), [metric]: value};
                assert.equal(reportFor({...stats, targetLimits}, live).error, "selection");
            }
        }
        const {container} = render(createElement(ProviderReport, {report}));
        assert.match(container.querySelector(".reference").textContent, /^Targets used · Download 100 Mbps/);
        assert.match(container.textContent, /A test meets its target if/);
        assert.doesNotMatch(container.innerHTML, /internal|fixture-password/);
    });

    it("keeps assessment unavailable distinct from zero graded, and notes differing samples", () => {
        const stats = payload([row(from), row(to, {upload: -1})]);
        assert.match(snapshot(stats), /Sample counts may differ/);
        for (const missing of [{targetMet: undefined}, {targetMet: null}, {targetLimits: undefined}]) {
            const text = snapshot({...stats, ...missing});
            assert.match(text, /cannot confirm the target assessment/);
            assert.doesNotMatch(text, /Targets used|No successful tests/);
        }
        const ungraded = payload([row(from), row(to)], () => ({download: null, upload: null, ping: null}));
        assert.match(snapshot(ungraded), /No successful tests could be rated/);
    });

    it("does not reaggregate a downsampled series, previous window or most recent result", () => {
        const rows = Array.from({length: 301}, (_, i) =>
            row(new Date(+from + i * 60000), {download: i === 300 ? 100000 : 80, upload: i + 1}));
        const stats = payload(rows);
        assert.equal(stats.downsampled, true);
        assert.notEqual(stats.download.avg, stats.download.median);
        const report = reportFor({...stats, data: {}, previous: payload(), latest: rows.at(-1)}, selected);
        for (const metric of ["ping", "download", "upload"]) assert.equal(report[metric], stats[metric].median);
        assert.equal(report.dated, rows.length);
        assert.equal(report.total, stats.tests.total);
        assert.equal(report.measured, stats.targetMet.measured);
    });

    it("accepts true calendar endpoints, even on a date that skips the last hour", () => {
        // In America/Nuuk the last instant of March 28 is 22:59:59.999.
        const nextDay = new Date(2026, 2, 29);
        const last = new Date(+nextDay - 1);
        const stats = payload([row(from), row(last)]);
        stats.dateRange.to = last.toISOString();
        const report = reportFor(stats, {...selected, dateRange: {from, to: from}});
        assert.equal(report.to, +last);
    });

    it("accepts the sole target only if the actual population also contains exactly that target", () => {
        const sole = {...selected, targets: [target], targetFilter: null, confirmedTarget: null};
        assert.equal(reportFor(payload(), sole).target, 7);
        for (const id of [null, 22]) {
            const mixed = payload([...entries, row(to, {targetId: id})]);
            assert.equal(reportFor(mixed, sole).error, "history");
            assert.equal(reportFor(mixed, selected).error, "selection");
        }
    });

    it("refuses unconfirmed, mixed, missing and changed target evidence", () => {
        const stats = payload();
        for (const targetIds of [undefined, [], [22], ["7"], [null], [7, 22]])
            assert.equal(reportFor({...stats, targetIds}, selected).error, "selection");
        for (const change of [{confirmedTarget: null}, {targetFilter: 22},
            {targetFilter: null, confirmedTarget: null}, {targets: []}])
            assert.equal(reportFor(stats, {...selected, ...change}).error, "target");
    });

    it("refuses stale dates, invalid bounds, a changed all-time flag or inconsistent counts", () => {
        const stats = payload();
        for (const change of [{from: new Date(+from + 1).toISOString()}, {to: new Date(+to - 1).toISOString()},
            {from: "invalid"}, {to: null}])
            assert.equal(reportFor({...stats, dateRange: {...stats.dateRange, ...change}}, selected).error, "selection");
        for (const change of [{askedCompare: false}, {tests: {total: 3, failed: 4}}, {rawDataPoints: 4},
            {rawDataPoints: 1.5}, {rawDataPoints: 0}, {rawDataPoints: undefined}])
            assert.equal(reportFor({...stats, ...change}, selected).error, "selection");
        const all = {...selected, dateRange: null};
        assert.equal(reportFor(stats, all).error, "selection");
        const allTime = reportFor({...stats, askedCompare: false}, all);
        assert.equal(allTime.allTime, true);
        assert.equal(allTime.from, +from);
        assert.equal(allTime.to, +to);
    });

    it("distinguishes absent target data, failures and a genuine measured zero", () => {
        const stats = payload([row(from, {download: 0, upload: -1, ping: 0}),
            row(to, {download: 0, upload: -1, ping: 0})], null);
        const report = reportFor(stats, selected);
        assert.equal(report.download, 0);
        assert.equal(report.upload, null);
        assert.equal(report.ping, null);
        assert.equal(report.measured, null);
        assert.match(snapshot(stats), /0 Mbps.*cannot confirm the target assessment/);
        for (const targetMet of [{met: 2, measured: 1}, {met: 0, measured: 3}])
            assert.equal(reportFor({...stats, targetMet}, selected).met, null);
        const failures = payload([entries[2], row(from, {download: -1, upload: -1, ping: -1})]);
        assert.match(snapshot(failures), /Not enough measurements.*Failed tests2 · 100%/);
        assert.match(snapshot(payload([row(from)])), /Not enough measurements/);
    });
});

describe("the local report action", () => {
    it("does not open or print an empty, unverified or blocked preview", (t) => {
        const open = t.mock.method(window, "open", () => null);
        assert.match(openProviderReport(payload([]), selected), /No tests between/);
        assert.match(openProviderReport({...payload([]), askedCompare: false},
            {...selected, dateRange: null}), /no tests available/i);
        assert.match(openProviderReport(payload(), {...selected, targetFilter: 22}), /single test target/);
        assert.match(openProviderReport({...payload(), askedCompare: false}, selected), /selection/);
        const all = {...selected, targetFilter: null, confirmedTarget: null};
        assert.match(openProviderReport(payload(), all), /single test target, even if only one has results/);
        const mixed = payload([...entries, row(to, {targetId: null})]);
        assert.match(openProviderReport(mixed, {...all, targets: [target]}), /only tests from your current target/);
        assert.equal(open.mock.callCount(), 0);
        assert.match(openProviderReport(payload(), selected), /new tab/);
        assert.equal(open.mock.callCount(), 1);
    });

    it("prints only the summary, without requesting any external assets", () => {
        const css = compile("pages/Statistics/components/providerReport.sass");
        assert.match(css, /@page\s*\{\s*size:\s*A4 portrait/);
        assert.match(css, /@media print\s*\{[\s\S]+?aside\s*\{\s*display:\s*none/);
        assert.doesNotMatch(css, /url\(|@import|@font-face/);
    });

    it("keeps CSV/JSON intact, restores focus, never fetches, and prints only on explicit request", (t) => {
        const popup = new JSDOM("<!doctype html><html><body></body></html>").window;
        t.after(() => popup.close());
        const open = t.mock.method(window, "open", () => popup);
        const print = t.mock.method(popup, "print", () => {});
        const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected export"); });
        const stats = {...payload(), previous: {url: target.url}, latest: {password: "fixture-password"},
            upload: {median: target.name}, labels: ["2001:db8::1"], node: "fixture-node"};
        const {container} = render(createElement(AlertProvider, null, createElement(ExportButton, {
            dateRange, onProviderReport: () => openProviderReport(stats, selected)
        })));
        const trigger = container.querySelector(".export-button");
        click(trigger);
        const options = [...container.querySelectorAll(".export-option")];
        assert.deepEqual(options.map(option => option.textContent), ["CSV", "JSON", "Provider report"]);
        focus(options[2]);
        click(options[2]);
        assert.equal(focused(), trigger);
        assert.equal(container.querySelector(".export-option"), null);
        assert.equal(open.mock.callCount(), 1);
        assert.deepEqual(open.mock.calls[0].arguments, ["about:blank", "_blank"]);
        assert.equal(popup.opener, null);
        const doc = popup.document;
        assert.match(doc.title, /MySpeed.*Provider report/);
        assert.match(doc.body.textContent, /Target #7.*70 Mbps.*N\/A/);
        assert.doesNotMatch(doc.documentElement.outerHTML,
            /192\.0\.2\.19|2001:db8|internal\.example|private\.test|fixture-|synthetic diagnostic|https?:/);
        assert.equal(doc.querySelector("a, img, iframe, script, link, form"), null);
        assert.equal(doc.querySelector("meta[name=referrer]").content, "no-referrer");
        assert.match(doc.querySelector("meta[http-equiv]").content, /default-src 'none'/);
        assert.equal(print.mock.callCount(), 0);
        click(doc.querySelector("button"));
        assert.equal(print.mock.callCount(), 1);
        assert.equal(fetch.mock.callCount(), 0);
    });
});

describe("a printed snapshot across live edits and route races", () => {
    it("never combines a new optimum with old counts or prints an abandoned response", async (t) => {
        const json = body => new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}});
        const no = () => {};
        const controls = {};
        const Driver = () => {
            [, controls.navigate] = useSearchParams();
            controls.reload = useContext(TargetsContext).reloadTargets;
            return null;
        };
        const originalError = console.error;
        t.mock.method(window.HTMLCanvasElement.prototype, "getContext", () => null);
        t.mock.method(Chart.prototype, "update", no);
        t.mock.method(console, "error", (...args) => {
            if (args[0] !== "Failed to create chart: can't acquire context from the given item") originalError(...args);
        });

        const lines = optimalDownload => [{...target, optimalDownload}, {id: 22, name: "Office"}];
        const answer = optimalDownload => payload([row(from, {download: 80}), row(to, {download: 80})],
            () => ({...limitsFor(), download: optimalDownload}));
        // Let the stale fetch resolve normally, even after the controller
        // aborts. The new answer must win in either order.
        const pending = [];
        let refill;
        let editing = false;
        const requests = [];
        t.mock.method(globalThis, "fetch", async (url) => {
            const {pathname, searchParams} = new URL(url, window.location.href);
            requests.push(pathname);
            if (pathname.endsWith("/targets")) {
                if (!editing) return json(lines(100));
                return new Promise(resolve => { refill = () => resolve(json(lines(500))); });
            }
            if (pathname.endsWith("/speedtests/statistics/")) {
                assert.equal(searchParams.get("target"), "7");
                return new Promise(resolve => pending.push(data => resolve(json(data))));
            }
            return json([]);
        });
        const previews = [];
        const prints = [];
        t.mock.method(window, "open", () => {
            const tab = new JSDOM("<!doctype html><html><body></body></html>").window;
            t.after(() => tab.close());
            previews.push(tab);
            tab.print = () => prints.push(tab.document.querySelector("main").textContent);
            return tab;
        });
        const dates = "from=2026-03-28&to=2026-03-30";
        const tree = [
            [ConfigContext, [{...limitsFor(), viewMode: false, previewMode: false}, no, no]],
            [NodeContext, [[], no, 0, no, no]],
            [PreferencesContext, [{selectedTarget: 7, selectedTargetNode: 0}, no]],
            [StatusContext, [{paused: false, running: false}, no, no]],
            [ToastNotificationContext, no],
            [SpeedtestContext, {speedtests: [], updateTests: no}],
            [ThemeContext, {theme: "dark", palette: "slate", setTheme: no, setPalette: no}]
        ].reduceRight((child, [context, value]) => createElement(context.Provider, {value}, child),
            createElement(AlertProvider, null,
                createElement(TargetsProvider, null, createElement(Driver), createElement(Statistics))));
        const {container} = render(createElement(MemoryRouter, {initialEntries: ["/?" + dates]}, tree));
        await settle(80);
        await settle(200);
        await settle();
        assert.equal(pending.length, 1);
        const open = () => {
            const calls = requests.length;
            click(container.querySelector(".export-button"));
            const entry = container.querySelector(".export-dropdown[data-report] .export-option:last-child");
            assert.equal(entry?.textContent, "Provider report");
            click(entry);
            assert.equal(requests.length, calls, "report requested new data");
        };
        const reject = () => {
            open();
            assert.equal(previews.length, 1);
            const dialog = window.document.querySelector('[role=dialog][aria-label="Provider report"]');
            assert.match(dialog.textContent, /Refresh Statistics/);
            click(focused());
            act(() => dialog.dispatchEvent(new window.AnimationEvent("animationend",
                {bubbles: true, animationName: "fadeOut"})));
        };
        pending[0](answer(100));
        await settle();
        open();
        assert.equal(previews.length, 1);

        // This is the same reload the editor requests after a successful save.
        // The old list remains visible while it waits; neither that interval
        // nor the later 500 Mbps list can supply evidence for the old grades.
        editing = true;
        act(() => { controls.reload(); });
        await settle();
        reject();
        refill();
        await settle();
        reject();
        click(previews[0].document.querySelector("button"));
        assert.match(prints[0], /Target met2 \/ 2 · 100%.*Targets used · Download 100 Mbps/);
        assert.doesNotMatch(prints[0], /500 Mbps/);

        act(() => { controls.navigate("from=2026-03-27&to=2026-03-30"); });
        await settle();
        assert.ok(container.querySelector(".statistic-stale"));
        act(() => { controls.navigate(dates); });
        await settle();
        assert.equal(pending.length, 3);
        pending[2](answer(500));
        await settle();
        pending[1]({...answer(100), dateRange: {...payload().dateRange, from: new Date(2026, 2, 27).toISOString()}});
        await settle();
        open();
        assert.equal(previews.length, 2);
        click(previews[1].document.querySelector("button"));
        assert.match(prints[1], /Target met0 \/ 2 · 0%.*Targets used · Download 500 Mbps/);
        assert.doesNotMatch(prints[1], /Target met2 \/ 2/);
    });
});
