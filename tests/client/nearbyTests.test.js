import {afterEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import {act, cleanup, click, createElement as h, render, settle, window} from "../helpers/renderHarness.js";
import {useState} from "react";
import i18next from "i18next";
import {AlertProvider} from "@/common/contexts/Alert";
import {ConfigContext} from "@/common/contexts/Config";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {NodeContext} from "@/common/contexts/Node";
import {TargetsContext} from "@/common/contexts/Targets";
import {SpeedtestContext} from "@/common/contexts/Speedtests";
import TestDetails from "@/common/components/TestDetails";
import Speedtest from "@/pages/Home/components/Speedtest";

const row = {id: 23, targetId: 7, created: "2026-10-25T00:59:30.000Z", ping: 0,
    download: 10, upload: 5, error: "Network unreachable"};
const other = {targetId: 8, result: {failed: false, offsetMs: -30125}};
const missing = {targetId: 9, result: null};
const reply = {id: 23, targetId: 7, created: row.created, windowMs: 300000, others: [missing, other]};
const select = query => window.document.querySelector(query);
const button = () => select(".detail-nearby button");
const text = () => select(".detail-nearby").textContent;
const respond = (changes, status = 200) => new Response(JSON.stringify({...reply, ...changes}), {status});
const originalFetch = globalThis.fetch;
afterEach(async () => {
    globalThis.fetch = originalFetch;
    cleanup();
    await i18next.changeLanguage("en");
});

const mount = overrides => {
    let change;
    const App = () => {
        const [data, setData] = useState({
            ids: [7, 8, 9], node: 0, historyRevision: 0, current: row, viewMode: false, ...overrides
        });
        change = edits => act(() => setData(before => ({...before, ...edits})));
        const targets = data.ids.map(id => ({id, name: "private.example", endpoint: "192.0.2.1"}));
        const test = data.current;
        const child = data.home
            ? h(Speedtest, {test, id: test.id, error: test.error, time: new Date(test.created)})
            : h(TestDetails, {test});
        return [
            [ConfigContext, [{viewMode: data.viewMode}]],
            [PreferencesContext, [{}]],
            [NodeContext, [[], null, data.node]],
            [TargetsContext, {targets, byId: Object.fromEntries(targets.map(t => [t.id, t]))}],
            [SpeedtestContext, {historyRevision: data.historyRevision, speedtests: data.speedtests}]
        ].reduceRight((inside, [context, value]) => h(context.Provider, {value}, inside),
            h(AlertProvider, null, child));
    };
    const view = render(h(App));
    return {change, ...view};
};

describe("failure comparison in test details", () => {
    it("reads once, and only after a click, on the displayed node, in configured order", async () => {
        const requests = [];
        globalThis.fetch = async (path, options) => {
            requests.push({path, options});
            return respond({diagnostic: "private.example", others: [missing, {...other, name: "192.0.2.1"}]});
        };
        mount({home: true, node: 42});
        assert.equal(button(), null);
        click(select(".speedtest"));
        assert.equal(button().getAttribute("aria-expanded"), "false");
        assert.equal(requests.length, 0);
        click(button());
        await settle();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].path, "/api/nodes/42/speedtests/23/nearby");
        assert.equal(requests[0].options.method, "GET");
        assert.equal(requests[0].options.cache, "no-store");
        assert.equal(button().getAttribute("aria-expanded"), "true");
        assert.match(text(), /within 5 minutes/);
        assert.match(text(), /does not identify the cause/);
        assert.match(text(), /#8Completed-30\.125 s.*#9No result/);
        assert.doesNotMatch(text(), /192\.0\.2|private|unreachable/i);
        click(button());
        assert.equal(select(".detail-nearby li"), null);
        assert.equal(requests.length, 1);
    });

    it("writes the offset with the interface language's separator, not the browser's", async () => {
        await i18next.changeLanguage("de");
        globalThis.fetch = async () => respond({});
        mount();
        click(button());
        await settle();
        assert.match(text(), /-30,125/);
    });

    it("recognises a stored failure with no text and handles a coincident and later test", async () => {
        globalThis.fetch = async () => respond({others: [
            {targetId: 8, result: {failed: true, offsetMs: 0}},
            {targetId: 9, result: {failed: false, offsetMs: 300000}}
        ]});
        mount({home: true, current: {...row, error: "", ping: "-1", upload: -1, download: -1}});
        assert.ok(select(".speedtest-failure"));
        click(select(".speedtest"));
        assert.equal(select(".detail-error-raw"), null);
        click(button());
        await settle();
        assert.match(text(), /#8Failed0 s.*#9Completed\+300 s/);
    });

    it("does not offer comparisons for successful rows, unknown targets or a single target", () => {
        const {change} = mount({current: {...row, error: ""}});
        assert.equal(button(), null);
        for (const current of [{...row, id: -1}, {...row, created: "bad"},
            {...row, created: "2026-02-30T10:00:00.000Z"}, {...row, targetId: null}]) {
            change({current});
            assert.equal(button(), null);
        }
        change({current: row, ids: [8, 9]});
        assert.equal(button(), null);
        change({ids: [7]});
        assert.equal(button(), null);
        assert.match(select(".detail-error").textContent, /No other target/);
    });

    it("rejects wrong anchors, incomplete or ambiguous target sets and invalid status or times", async () => {
        mount();
        for (const bad of [{id: 12}, {targetId: 8}, {created: "stale"}, {windowMs: 99},
            {others: null}, {others: [other]}, {others: [other, other]}, {others: [null, missing]},
            {others: [{targetId: 7, result: null}, other]},
            ...[{}, {failed: "true", offsetMs: 0}, {failed: false, offsetMs: 0.1},
                {failed: true, offsetMs: 300001}].map(result => ({others: [{...other, result}, missing]}))]) {
            globalThis.fetch = async () => respond(bad);
            click(button());
            await settle();
            assert.match(text(), /Comparison unavailable/);
            assert.equal(select(".detail-nearby li"), null);
            click(button());
        }
    });

    it("distinguishes a failed request from genuine absence and never echoes the error", async () => {
        mount();
        globalThis.fetch = async () => respond({message: "private.example 192.0.2.1"}, 503);
        click(button());
        await settle();
        assert.match(text(), /Comparison unavailable/);
        assert.doesNotMatch(text(), /No result|private|192\.0/);
        click(button());
        globalThis.fetch = async () => respond({others: [missing, {...other, result: null}]});
        click(button());
        await settle();
        assert.equal(text().match(/No result/g).length, 2);
    });

    it("cancels on close and ignores a late answer even after reopening", async () => {
        let resolve, signal;
        globalThis.fetch = (_, options) => {
            signal = options.signal;
            return new Promise(done => {resolve = done;});
        };
        mount();
        click(button());
        assert.equal(select(".detail-nearby [role=status]").getAttribute("aria-busy"), "true");
        click(button());
        assert.ok(signal.aborted);
        globalThis.fetch = async () => respond();
        click(button());
        await settle();
        resolve(respond({others: []}));
        await settle();
        assert.match(text(), /Completed/);
        assert.doesNotMatch(text(), /unavailable/);
    });

    it("drops stale data across node, test, history, target and permission changes", async () => {
        const pending = [];
        globalThis.fetch = (_, {signal}) => new Promise(resolve => pending.push({signal, resolve}));
        const {change, unmount} = mount();
        for (const edit of [{node: 37}, {viewMode: true}, {historyRevision: 1}, {ids: [7, 9, 8]},
            {speedtests: [row, other]}, {speedtests: [row]},
            {current: {...row, id: 99}}]) {
            click(button());
            const active = pending.at(-1);
            change(edit);
            assert.ok(active.signal.aborted);
            active.resolve(respond());
            await settle();
            assert.equal(button().getAttribute("aria-expanded"), "false");
            assert.equal(select(".detail-nearby li"), null);
        }
        click(button());
        unmount();
        assert.ok(pending.at(-1).signal.aborted);
        // Resolve even the abandoned mock so the request helper can disarm
        // its real timeout rather than keeping this worker alive for it.
        pending.at(-1).resolve(respond());
        await settle();
    });
});
