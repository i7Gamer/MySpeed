import {afterEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import {
    act, cleanup, click, createElement as h, focus, focused, keydown, render, settle, window
} from "../helpers/renderHarness.js";
import {useContext, useState} from "react";
import {ProviderSwitch} from "../../client/src/pages/Statistics/components/ProviderSwitch.jsx";
import {PreferencesContext} from "../../client/src/common/contexts/Preferences/PreferencesContext.jsx";
import {ConfigContext} from "../../client/src/common/contexts/Config/ConfigContext.jsx";
import {NodeContext} from "../../client/src/common/contexts/Node/NodeContext.jsx";
import {TargetsContext, TargetsProvider} from "../../client/src/common/contexts/Targets/TargetsContext.jsx";

const select = selector => window.document.querySelector(selector);
const dialog = () => select(".provider-switch");
const submit = () => select(".provider-switch button");
const setDate = (value = "2024-04-01") => act(() => {
    const input = select(".provider-switch input");
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new window.Event("input", {bubbles: true}));
});
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const sample = {matched: 3, usable: 4};
const speed = {slots: 3, before: sample, after: sample, values: {before: 160, after: 120, low: -96, high: 32}};
const payload = (overrides = {}) => ({providerSwitch: {
    date: "2024-04-01", zone, target: 7,
    before: {from: "2024-03-04", to: "2024-03-31", total: 5, failed: 1},
    after: {from: "2024-04-02", to: "2024-04-29", total: 4, failed: 0},
    metrics: {download: speed, upload: speed, ping: {...speed, slots: 2, values: null}},
    ...overrides
}});
const respond = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {status, headers});
const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
});

const open = (overrides = {}) => {
    let change;
    const App = () => {
        const [settings, setSettings] = useState({
            node: 0, ids: [7, 22], target: 7, prefs: {}, snapshotNode: undefined, pending: false, ...overrides
        });
        change = edits => act(() => setSettings(before => ({...before, ...edits})));
        const targets = settings.ids.map(id => ({id, name: "private.example"}));
        const targetsReadyFor = node => !settings.pending && node === (settings.snapshotNode ?? settings.node);
        return h(PreferencesContext.Provider, {value: [settings.prefs]},
            h(TargetsContext.Provider, {value: {confirmedTarget: settings.target, targets,
                targetsReadyFor, canSnapshotTargets: targetsReadyFor}},
                h(ProviderSwitch, {node: settings.node})));
    };
    render(h(App));
    const trigger = select(".provider-switch-trigger");
    focus(trigger);
    click(trigger);
    return {trigger, change};
};

describe("Provider switch in Statistics", () => {
    it("uses the confirmed target and that node, only on request; keeps the units and signed change", async () => {
        const requests = [];
        globalThis.fetch = async (path, options) => {
            requests.push({path, options});
            return respond(payload());
        };
        const {trigger} = open({node: 42, prefs: {speedUnit: "mbytes"}});
        assert.equal(select("[role=dialog]").getAttribute("aria-label"), "Provider switch");
        assert.equal(submit().disabled, true);
        setDate();
        assert.equal(requests.length, 0);
        click(submit());
        await settle();
        assert.equal(requests.length, 1);
        const url = new URL(requests[0].path, "https://test.example");
        assert.equal(url.pathname, "/api/nodes/42/speedtests/statistics/");
        assert.deepEqual(Object.fromEntries(url.searchParams), {target: "7", tz: zone, switchDate: "2024-04-01"});
        assert.equal(requests[0].options.method, "GET");
        assert.match(dialog().textContent, /MB\/s/);
        assert.match(dialog().textContent, /20 → 15 \(-5\)/);
        assert.match(dialog().textContent, /-12 … \+4/);
        assert.match(dialog().textContent, /3\/4 → 3\/4/);
        assert.match(dialog().textContent, /At least 3 matched/);
        assert.doesNotMatch(dialog().textContent, /private\.example/);
        keydown(submit(), "Escape");
        assert.equal(dialog(), null);
        assert.equal(focused(), trigger);
    });

    it("never guesses a multi-target selection or submits a pending/deleted one", () => {
        const {change} = open({target: null});
        assert.equal(submit(), null);
        assert.match(dialog().textContent, /Select one test target/);
        change({target: 9});
        assert.equal(submit(), null);
        change({target: 7, ids: []});
        assert.equal(submit(), null);
        change({ids: [22], target: null});
        assert.ok(submit());
        assert.match(dialog().textContent, /#22/);
    });

    it("never compares with a previous node’s singleton or a pending target refresh", async () => {
        const requests = [];
        globalThis.fetch = async path => {
            requests.push(path);
            return respond(payload({target: 22}));
        };
        const {change} = open({node: 7, ids: [7], snapshotNode: 7});
        setDate();
        change({node: 22});
        assert.equal(submit(), null);
        change({snapshotNode: 22, pending: true});
        assert.equal(submit(), null);
        assert.equal(requests.length, 0);
        change({ids: [22], pending: false});
        setDate();
        click(submit());
        await settle();
        assert.equal(requests.length, 1);
        assert.match(requests[0], /nodes\/22\/.*target=22/);
    });

    it("ignores an old node’s retained refresh callback after the new list arrives", async () => {
        const requests = [], preferences = [];
        let switchNode, observed;
        const heldEdit = Promise.withResolvers();
        globalThis.fetch = async path => {
            requests.push(path);
            const isA = path.includes("/nodes/7/");
            return respond(isA ? [{id: 71}, {id: 72}] : [{id: 21}, {id: 22}]);
        };
        const Probe = () => { observed = useContext(TargetsContext); return null; };
        const App = () => {
            const [node, next] = useState(7);
            switchNode = next;
            return h(NodeContext.Provider, {value: [[], () => {}, node]},
                h(ConfigContext.Provider, {value: [{viewMode: true}]},
                    h(PreferencesContext.Provider, {value: [
                        {selectedTarget: 22, selectedTargetNode: 22}, value => preferences.push(value)
                    ]}, h(TargetsProvider, null, h(Probe)))));
        };
        render(h(App));
        await settle();
        const oldReload = observed.reloadTargets;
        const edit = heldEdit.promise.then(oldReload);
        await act(() => switchNode(22));
        await settle();
        assert.deepEqual(observed.targets.map(x => x.id), [21, 22]);
        assert.equal(observed.canSnapshotTargets(), true);
        const requestsBefore = requests.length;
        await act(async () => { heldEdit.resolve(); await edit; });
        assert.equal(requests.length, requestsBefore);
        assert.deepEqual(observed.targets.map(x => x.id), [21, 22]);
        assert.deepEqual(preferences, []);
    });

    it("refreshes a revisited node when its earlier save completes", async () => {
        const requests = [], firstLoad = Promise.withResolvers(), saved = Promise.withResolvers(),
            refreshed = Promise.withResolvers();
        let switchNode, observed, callsToA = 0;
        globalThis.fetch = async path => {
            requests.push(path);
            if (!path.includes("/nodes/7/")) return respond([{id: 22}]);
            switch (++callsToA) {
                case 1: return firstLoad.promise;
                case 2: return respond([{id: 71, optimalDownload: 100}]);
                default: return refreshed.promise;
            }
        };
        const Probe = () => { observed = useContext(TargetsContext); return null; };
        const App = () => {
            const [node, next] = useState(7);
            switchNode = next;
            return h(NodeContext.Provider, {value: [[], () => {}, node]},
                h(ConfigContext.Provider, {value: [{viewMode: true}]},
                    h(PreferencesContext.Provider, {value: [{}, () => {}]},
                        h(TargetsProvider, null, h(Probe)))));
        };
        render(h(App));
        await settle();
        assert.equal(callsToA, 1);
        const priorReload = observed.reloadTargets;
        const edit = saved.promise.then(priorReload);
        await act(() => switchNode(22));
        await settle();
        assert.equal(observed.targets[0].id, 22);
        await act(() => switchNode(7));
        await settle();
        assert.equal(observed.targets[0].optimalDownload, 100);
        assert.equal(observed.canSnapshotTargets(), true);
        const count = requests.length;
        await act(async () => saved.resolve());
        assert.equal(requests.length, count + 1);
        assert.match(requests.at(-1), /nodes\/7\/.*targets/);
        assert.equal(observed.canSnapshotTargets(), false);
        await act(async () => firstLoad.resolve(respond([{id: 71, optimalDownload: 75}])));
        assert.equal(observed.canSnapshotTargets(), false);
        assert.equal(observed.targets[0].optimalDownload, 100);
        await act(async () => {
            refreshed.resolve(respond([{id: 71, optimalDownload: 500}]));
            await edit;
        });
        assert.equal(observed.targets[0].optimalDownload, 500);
        assert.equal(observed.canSnapshotTargets(), true);
    });

    it("cancels stale responses across edits, node and target changes, and dismissal", async () => {
        const pending = [];
        globalThis.fetch = (path, {signal}) => new Promise(resolve => pending.push({signal, resolve}));
        const {change} = open();
        const begin = () => {
            setDate();
            click(submit());
            return pending.at(-1);
        };
        const old = begin();
        assert.equal(submit().disabled, true);
        setDate("2024-04-02");
        assert.equal(old.signal.aborted, true);
        const newest = begin();
        newest.resolve(respond(payload()));
        await settle();
        assert.ok(select(".provider-switch-metric"));
        old.resolve(respond({}));
        await settle();
        assert.ok(select(".provider-switch-metric"));
        setDate("2024-04-02");
        assert.equal(select(".provider-switch-metric"), null);
        for (const edits of [{node: 2}, {target: 22}, {target: 7}]) {
            const call = begin();
            change(edits);
            assert.equal(call.signal.aborted, true);
            call.resolve(respond(payload()));
            await settle();
            assert.equal(select(".provider-switch-metric"), null);
            assert.equal(select("[role=alert]"), null);
            assert.equal(select(".provider-switch input").value, "");
        }
        const last = begin();
        keydown(submit(), "Escape");
        assert.equal(last.signal.aborted, true);
        last.resolve(respond(payload()));
        await settle();
        assert.equal(dialog(), null);
    });

    it("distinguishes an empty period from zero measured speed", async () => {
        const none = {matched: 0, usable: 0};
        const metric = {slots: 0, before: {matched: 0, usable: 3}, after: none, values: null};
        const data = payload({after: {from: null, to: null, total: 0, failed: 0},
            metrics: {download: metric, upload: metric, ping: metric}});
        globalThis.fetch = async () => respond(data);
        open();
        setDate();
        click(submit());
        await settle();
        assert.match(dialog().textContent, /No full day yet/);
        assert.equal(select(".provider-switch-metric strong"), null);
        assert.match(dialog().textContent, /0\/3 → 0\/0/);
    });

    it("refuses a legacy, inconsistent, wrong-target, wrong-zone or stale answer without displaying raw errors", async () => {
        open();
        setDate();
        for (const result of [{tests: {total: 0}}, null, payload({date: "2024-04-02"}), payload({target: 22}),
            payload({zone: "Wrong/Zone"}), payload({metrics: {download: speed}}),
            payload({before: {...payload().providerSwitch.before, from: "2024-03-03"}}),
            payload({after: {...payload().providerSwitch.after, to: "2024-04-30"}}),
            payload({after: {...payload().providerSwitch.after, from: "2024-04-01"}}),
            payload({metrics: {...payload().providerSwitch.metrics, upload: {...speed, slots: 7}}}),
            payload({metrics: {...payload().providerSwitch.metrics, download: {...speed, values: null}}})]) {
            globalThis.fetch = async () => respond(result);
            click(submit());
            await settle();
            assert.match(select("[role=alert]").textContent, /unavailable/);
            assert.equal(select(".provider-switch-metric"), null);
        }
        for (const [status, code, expected] of [[422, "STATISTICS_RANGE_TOO_LARGE", /Too many/],
            [503, "STATISTICS_BUSY", /busy/], [400, null, /unavailable/]]) {
            globalThis.fetch = async () => respond({code, message: "private.example"}, status, {"Retry-After": "5"});
            click(submit());
            await settle();
            assert.match(select("[role=alert]").textContent, expected);
            assert.doesNotMatch(dialog().textContent, /private\.example/);
        }
        globalThis.fetch = async () => respond(payload());
        click(submit());
        await settle();
        assert.equal(select("[role=alert]"), null);
        assert.ok(select(".provider-switch-metric"));
    });
});
