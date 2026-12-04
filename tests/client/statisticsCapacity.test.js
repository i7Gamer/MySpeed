import {after, afterEach, before, describe, it} from "node:test";
import assert from "node:assert/strict";
import {act, cleanup, click, createElement as h, render, settle, window} from "../helpers/renderHarness.js";
import {Chart} from "chart.js";
import {useState} from "react";
import {MemoryRouter} from "react-router-dom";
import {Statistics} from "@/pages/Statistics/Statistics";
import {ConfigContext} from "@/common/contexts/Config";
import {NodeContext} from "@/common/contexts/Node";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {TargetsContext} from "@/common/contexts/Targets";
import {SpeedtestContext} from "@/common/contexts/Speedtests";
import {StatusContext} from "@/common/contexts/Status";
import {AlertProvider} from "@/common/contexts/Alert";

const originalFetch = globalThis.fetch;
const originalGetContext = window.HTMLCanvasElement.prototype.getContext;
const originalConsoleError = console.error;
const originalChartUpdate = Chart.prototype.update;
const noop = () => {};
const body = () => window.document.body.textContent;
const guide = /shorter period or a single target/i;
const busy = /statistics are busy/i;
const success = {
    tests: {total: 1, failed: 0},
    time: {avg: null, min: null, max: null},
    download: {avg: null, min: null, max: null},
    upload: {avg: null, min: null, max: null},
    ping: {avg: null, min: null, max: null},
    labels: [], data: {ping: [], download: [], upload: []},
    hourlyAverages: [], downsampled: true
};
const rangeFailure = () => json({code: "STATISTICS_RANGE_TOO_LARGE", message: "server-only range text"}, 422);
const busyFailure = (seconds = "0") => json({code: "STATISTICS_BUSY", message: "server-only busy text"}, 503,
    {"Retry-After": seconds});
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {status, headers});

before(() => {
    // Canvas layout is outside jsdom. Keep the real controls, effects and fetch
    // path; skip only chart painting and its well-known missing context warning.
    window.HTMLCanvasElement.prototype.getContext = () => null;
    Chart.prototype.update = noop;
    console.error = (...args) => {
        if (args[0] !== "Failed to create chart: can't acquire context from the given item") originalConsoleError(...args);
    };
});
afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
});
after(() => {
    window.HTMLCanvasElement.prototype.getContext = originalGetContext;
    Chart.prototype.update = originalChartUpdate;
    console.error = originalConsoleError;
});

const twoTargets = [{id: 1, name: "Alpha"}, {id: 2, name: "Beta"}];
const mount = ({reply, compare = false}) => {
    const calls = [];
    let setTarget;
    globalThis.fetch = async (url, {signal} = {}) => {
        const target = new URL(url, window.location.href);
        if (!target.pathname.endsWith("/speedtests/statistics/")) return json([]);
        const kind = target.searchParams.has("targets") ? "comparison" : target.searchParams.has("points") ? "detail" : "main";
        const call = {kind, target: target.searchParams.get("target"), signal};
        calls.push(call);
        return reply(call, calls.filter(item => item.kind === kind).length);
    };
    const Component = () => {
        const [selectedTarget, select] = useState(null);
        setTarget = select;
        return h(MemoryRouter, {}, h(AlertProvider, {},
            h(ConfigContext.Provider, {value: [{viewMode: false}, noop]},
                h(NodeContext.Provider, {value: [[], noop, 0]},
                    h(PreferencesContext.Provider, {value: [{fullChartDetail: true}, noop]},
                        h(SpeedtestContext.Provider, {value: {historyRevision: 0, speedtests: [], updateTests: noop}},
                            h(StatusContext.Provider, {value: [{}, noop, noop]},
                                h(TargetsContext.Provider, {value: {
                                targets: compare ? twoTargets : [], selectedTarget,
                                pageTargetFor: () => null, confirmedTarget: selectedTarget, selectionFor: () => ({})
                            }}, h(Statistics)))))))));
    };
    const page = render(h(Component));
    return {calls, page, chooseTarget: (id) => act(() => setTarget(id))};
};

const ready = async () => {
    await settle(65);
    await settle(165);
    await settle();
};
const openDownload = async () => {
    const pane = [...window.document.querySelectorAll(".chart-container[role=button]")]
        .find(node => node.querySelector(".chart-title")?.textContent.includes("Download"));
    assert.ok(pane, "the actual Download chart must be expandable");
    click(pane);
    await settle();
};
const entries = (calls, kind) => calls.filter(call => call.kind === kind);

describe("Statistics capacity feedback on the page", () => {
    for (const kind of ["main", "detail", "comparison"]) {
        it(`translates the typed 422 on the ${kind} read`, async () => {
            const {calls} = mount({compare: kind === "comparison",
                reply: call => call.kind === kind ? rangeFailure() : json(success)});
            await ready();
            if (kind === "detail") await openDownload();
            assert.equal(entries(calls, kind).length, 1);
            assert.match(body(), guide);
            assert.doesNotMatch(body(), /server-only range text/);
        });
    }

    it("retries a busy main read, then renders the final localized error after a bounded number of attempts", async () => {
        const {calls} = mount({reply: () => busyFailure()});
        await ready();
        await settle(450);
        assert.equal(entries(calls, "main").length, 3);
        assert.match(body(), busy);
        assert.doesNotMatch(body(), /server-only busy text/);
    });

    it("retries both the detail and comparison reads when they briefly fail", async () => {
        const {calls} = mount({compare: true, reply: ({kind}, ordinal) => {
            if (kind !== "main" && ordinal === 1) return busyFailure();
            return json(kind === "comparison" ? {byTarget: {1: success, 2: success}} : success);
        }});
        await ready();
        await openDownload();
        await settle(450);
        assert.equal(entries(calls, "detail").length, 2);
        assert.equal(entries(calls, "comparison").length, 2);
        assert.doesNotMatch(body(), busy);
    });

    it("does not retry before a longer Retry-After and localizes the final detail error", async () => {
        const {calls} = mount({reply: ({kind}) => kind === "detail" ? busyFailure("120") : json(success)});
        await ready();
        await openDownload();
        await settle(300);
        assert.equal(entries(calls, "detail").length, 1);
        assert.match(body(), busy);
        assert.doesNotMatch(body(), /server-only busy text/);
    });

    it("names a terminal detail failure without hiding the summarized chart", async () => {
        const {calls} = mount({reply: ({kind}) => kind === "detail"
            ? json({message: "internal detail incident"}, 502) : json(success)});
        await ready();
        await openDownload();
        const hint = window.document.querySelector(".chart-detail-hint");
        assert.match(hint.querySelector('[role="alert"]')?.textContent ?? "", /couldn't load/i);
        assert.ok(window.document.querySelector('[role="dialog"] .chart-container'));
        assert.equal(entries(calls, "detail").length, 1);
        assert.doesNotMatch(body(), /internal detail incident/);
    });

    it("offers one deliberate same-key comparison retry after bounded automatic attempts", async () => {
        const {calls} = mount({compare: true, reply: ({kind}, ordinal) => {
            if (kind !== "comparison") return json(success);
            return ordinal <= 3 ? busyFailure() : json({byTarget: {1: success, 2: success}});
        }});
        await ready();
        await settle(350);
        assert.equal(entries(calls, "comparison").length, 3);
        assert.match(body(), busy);
        const retry = [...window.document.querySelectorAll("button")]
            .find(button => button.textContent.trim() === "Try again");
        assert.ok(retry, "a settled comparison must be retryable without changing range or targets");
        click(retry);
        await settle();
        assert.equal(entries(calls, "comparison").length, 4);
        assert.equal(entries(calls, "main").length, 1);
        assert.doesNotMatch(body(), busy);
        assert.ok(![...window.document.querySelectorAll("button")]
            .some(button => button.textContent.trim() === "Try again"));
    });

    it("cancels queued comparison retries when choosing a single target", async () => {
        const {calls, chooseTarget} = mount({compare: true,
            reply: ({kind}) => kind === "comparison" ? busyFailure("1") : json(success)});
        await ready();
        const [old] = entries(calls, "comparison");
        assert.ok(old);
        chooseTarget(2);
        await settle(1050);
        assert.equal(entries(calls, "comparison").length, 1);
        assert.equal(old.signal.aborted, true);
        assert.doesNotMatch(body(), busy);
    });

    it("cancels queued retries on a changed target and does not surface a stale error", async () => {
        const {calls, chooseTarget} = mount({reply: ({target}) => target === null ? busyFailure("1") : json(success)});
        await ready();
        const [old] = entries(calls, "main");
        assert.ok(old);
        chooseTarget(2);
        await settle(1050);
        assert.deepEqual(entries(calls, "main").map(call => call.target), [null, "2"]);
        assert.equal(old.signal.aborted, true);
        assert.doesNotMatch(body(), busy);
    });
});
