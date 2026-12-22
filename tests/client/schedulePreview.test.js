import {afterEach, it} from "node:test";
import assert from "node:assert/strict";
import {useState} from "react";
import {act, cleanup, click, createElement as h, render, window} from "../helpers/renderHarness.js";
import i18next, {t} from "i18next";
import german from "../../client/public/assets/locales/de.json" with {type: "json"};
import {FrequencyDialog} from "@/common/components/FrequencyDialog/FrequencyDialog";
import {ConfigContext} from "@/common/contexts/Config";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {TargetsContext} from "@/common/contexts/Targets";
import {NodeContext} from "@/common/contexts/Node";
import {StatusContext} from "@/common/contexts/Status";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {removeStored, writeStored} from "@/common/utils/Storage";

const {document} = window;
const fetch = globalThis.fetch;
const panel = () => document.querySelector(".schedule-preview");
const times = () => [...document.querySelectorAll(".schedule-preview time")];
const save = () => document.querySelector(".dialog-buttons button");
const preset = index => click(document.querySelectorAll('[role="radio"]')[index]);
const OFFSET = 3600000;
const sample = (bytes = 230000000000) => {
    const asOf = Date.parse("2026-03-28T22:00Z");
    return {state: "ready", checkedCron: "0 * * * *", asOf, zone: "Europe/Zurich", targets: 2, rounds: 720, bytes,
        runs: [1, 2, 3, 4, 5].map(n => ({at: asOf + n * OFFSET, offset: n <= 2 ? -60 : -120}))};
};

afterEach(async () => {
    cleanup();
    globalThis.fetch = fetch;
    removeStored("currentNode");
    await i18next.changeLanguage("en");
});

const mount = (ctx, initial = {}) => {
    const requests = [], reloads = [];
    let dispatch;
    ctx.mock.timers.enable({apis: ["setTimeout"]});
    globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
        // Complete even when aborted, as late responses can still do.
        requests.push({url, init, data: JSON.parse(init.body),
            reject: () => act(async () => reject(new Error("Unavailable"))),
            answer: (body = {}, status = 200) => act(async () => resolve(Response.json(body, {status})))});
    });
    const Fixture = () => {
        const [state, set] = useState({node: null, open: true, cron: "0 * * * *", timezone: "Europe/Zurich",
            scheduleOffset: "false", ...initial});
        dispatch = changes => act(() => {
            if (changes.node === null) removeStored("currentNode");
            else if ("node" in changes) writeStored("currentNode", changes.node);
            set(previous => ({...previous, ...changes}));
        });
        const providers = [
            [ConfigContext, [state, options => reloads.push(options)]], [PreferencesContext, [{timeFormat: state.timeFormat}]],
            [TargetsContext, {targets: state.targets}], [NodeContext, [[], null, state.node]],
            [StatusContext, [{paused: state.paused}]], [ToastNotificationContext, () => {}]
        ];
        return providers.reduce((child, [context, value]) => h(context.Provider, {value}, child),
            h(FrequencyDialog, {open: state.open, onClose: () => set(prev => ({...prev, open: false}))}));
    };
    render(h(Fixture));
    return {requests, reloads, update: changes => dispatch(changes), tick: (ms = 301) => act(() => ctx.mock.timers.tick(ms))};
};

it("renders all five server wall times, including the skipped hour, in the chosen locale", async ctx => {
    i18next.addResourceBundle("de", "translation", german);
    await i18next.changeLanguage("de");
    const {requests, tick} = mount(ctx, {scheduleOffset: "true"});
    tick();
    assert.equal(requests.length, 1);
    const first = requests[0];
    assert.equal(first.url, "/api/config/schedulePreview");
    assert.equal(first.init.method, "POST");
    assert.equal(first.init.cache, "no-store");
    assert.deepEqual(first.data, {cron: "0 * * * *"});
    await first.answer(sample());
    assert.deepEqual(times().map(x => x.textContent), [
        "00:00 UTC+1:00", "01:00 UTC+1:00", "03:00 UTC+2:00", "04:00 UTC+2:00", "05:00 UTC+2:00"
    ]);
    assert.deepEqual(times().map(x => x.dateTime), sample().runs.map(x => new Date(x.at).toISOString()));
    assert.match(panel().textContent, /Europe\/Zurich/);
    assert.match(panel().textContent, /230 GB/);
    assert.ok(panel().textContent.includes(german.update.preview.offset));
    tick(300001);
    assert.ok(panel().textContent.includes(german.update.preview.expired));
    assert.equal(requests.length, 1);
    click(panel().querySelector("button"));
    tick();
    assert.equal(requests.length, 2);
});

it("debounces changes, cancels stale drafts on A → B → A and never prints an old node response", async ctx => {
    const {requests, tick, update} = mount(ctx);
    tick();
    preset(1);
    tick(100);
    preset(2);
    tick();
    assert.equal(requests.length, 2);
    assert.ok(requests[0].init.signal.aborted);
    await requests[1].answer(sample(0));
    await requests[0].answer({state: "invalid"});
    assert.match(panel().textContent, /0 B/);
    assert.equal(save().disabled, false);
    update({node: 7});
    assert.equal(times().length, 0);
    tick();
    assert.equal(requests[2].url, "/api/nodes/7/config/schedulePreview");
    update({targets: [{id: 9, provider: "ookla", enabled: true}]});
    tick();
    await requests[3].answer(sample(null));
    await requests[2].answer(sample());
    assert.equal(times().length, 5);
    assert.ok(panel().textContent.includes(t("update.preview.unknown")));
    assert.equal(panel().querySelector("strong"), null);
    update({paused: true});
    assert.equal(times().length, 0);
    tick();
    await requests[4].answer({state: "paused", checkedCron: "0 * * * *"});
    assert.ok(panel().textContent.includes(t("update.preview.paused")));
    update({paused: false, targets: [{id: 9, enabled: true, provider: "iperf3"}]});
    tick();
    await requests[5].answer({...sample(null), modeUnknown: true});
    assert.ok(panel().textContent.includes(t("update.preview.mode")));
});

it("does not send a draft in a closed, invalid, demo or read-only editor", ctx => {
    const {requests, tick, update} = mount(ctx, {open: false, cron: "* * * * * *"});
    tick();
    update({open: true});
    tick();
    assert.ok(panel().textContent.includes(t("update.preview.invalid")));
    assert.equal(save().disabled, true);
    preset(1);
    update({previewMode: true});
    tick();
    update({previewMode: false, viewMode: true});
    tick();
    assert.equal(requests.length, 0);
});

it("invalidates an old preview during save and pins both writes to the original node", async ctx => {
    const {requests, tick, update} = mount(ctx);
    tick();
    click(save());
    assert.equal(panel(), null);
    assert.equal(save().disabled, true);
    update({node: 8});
    await requests[0].answer(sample());
    assert.equal(panel(), null);
    assert.ok(requests[0].init.signal.aborted);
    await requests[1].answer();
    await requests[2].answer();
    tick(1000);
    assert.deepEqual(requests.map(r => [r.init.method, r.url]), [
        ["POST", "/api/config/schedulePreview"], ["PATCH", "/api/config/cron"],
        ["PATCH", "/api/config/scheduleOffset"]
    ]);
});

for (const [name, move, node] of [
    ["another tab selects a different node", () => writeStored("currentNode", 37), 42],
    ["this tab moves to a different node", rig => rig.update({node: 37}), 37]
]) {
    it(`reloads the settings of the node on screen when ${name} during a save`, async ctx => {
        const rig = mount(ctx, {node: 42});
        await act(async () => click(save()));
        move(rig);
        await rig.requests.find(({url}) => url.endsWith("/config/cron")).answer();
        await rig.requests.find(({url}) => url.endsWith("/config/scheduleOffset")).answer();
        assert.deepEqual(rig.reloads, [{node}]);
    });
}

it("leaves the choice of node to the stored selection when the dialog is gone before a save ends", async ctx => {
    // Nodes are switched on /nodes, where the header and this dialog unmount.
    const {requests, reloads} = mount(ctx, {node: 42});
    await act(async () => click(save()));
    cleanup();
    writeStored("currentNode", 37);
    await requests.find(({url}) => url.endsWith("/config/cron")).answer();
    await requests.find(({url}) => url.endsWith("/config/scheduleOffset")).answer();
    assert.deepEqual(reloads, [{node: null}], "the node left behind must not replace the one on screen");
});

it("rejects scheduler-invalid rules, permits valid silent rules and avoids inventing old-node traffic", async ctx => {
    const {requests, tick} = mount(ctx, {cron: "0 0 31 4 1"});
    tick();
    assert.equal(save().disabled, true);
    await requests[0].answer({state: "invalid"});
    assert.equal(save().disabled, true);
    preset(1);
    tick();
    await requests[1].answer({state: "quiet", checkedCron: "0,30 * * * *"});
    assert.equal(save().disabled, false);
    assert.ok(panel().textContent.includes(t("update.preview.quiet")));
    preset(2);
    tick();
    await requests[2].answer({}, 404);
    assert.ok(panel().textContent.includes(t("update.preview.legacy")));
    assert.equal(times().length, 0);
    assert.equal(panel().querySelector("strong"), null);
});

it("retains neither stale nor malformed data after an offset edit or a manual retry", async ctx => {
    const {requests, tick} = mount(ctx, {timeFormat: "12h"});
    tick();
    await requests[0].answer(sample());
    assert.match(times()[0].textContent, /12:00.*AM/i);
    click(document.querySelector('[role="switch"]'));
    assert.equal(times().length, 0);
    tick();
    await requests[1].answer({...sample(), runs: []});
    assert.ok(panel().textContent.includes(t("update.preview.unavailable")));
    click(panel().querySelector("button"));
    tick();
    await requests[2].answer({state: "busy"}, 503);
    assert.equal(times().length, 0);
    assert.ok(panel().textContent.includes(t("update.preview.unavailable")));
});

const changeRule = text => act(() => {
    const input = document.querySelector(".frequency-input");
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, text);
    input.dispatchEvent(new window.Event("input", {bubbles: true}));
});

it("never PATCHes a v5-only custom rule after a busy, failed, legacy, mismatched or malformed preview", async ctx => {
    const {requests, tick} = mount(ctx, {cron: "30 2 * * *"});
    const impossible = "0 0 31 4 1";
    changeRule(impossible);
    const tries = [
        request => request.answer({state: "busy"}, 503),
        request => request.answer({state: "ready", checkedCron: impossible, runs: []}),
        request => request.answer({state: "quiet"}),
        request => request.answer({...sample(), state: "partial", checkedCron: impossible, runs: []}),
        request => request.answer({...sample(), state: "partial", checkedCron: impossible}),
        request => request.answer({...sample(), state: "partial", checkedCron: impossible, runs: sample().runs.slice(0, 1)}),
        request => request.answer({state: "disabled", checkedCron: impossible}),
        request => request.answer(sample()),
        request => request.answer({}, 404),
        request => request.reject(),
        request => request.answer({state: "unavailable"})
    ];
    for (const answer of tries) {
        tick();
        assert.equal(save().disabled, true);
        const attempt = requests.at(-1);
        assert.deepEqual(attempt.data, {cron: impossible});
        await answer(attempt);
        assert.equal(save().disabled, true);
        click(save());
        assert.equal(times().length, 0);
        assert.equal(panel().querySelector(".frequency-next-run"), null);
        assert.ok(requests.every(request => request.init.method === "POST"));
        click(panel().querySelector("button"));
    }
    tick();
    await requests.at(-1).answer({state: "invalid"});
    assert.equal(save().disabled, true);
    click(save());
    assert.equal(requests.length, tries.length + 1);
});

it("requires fresh acceptance for a custom rule after expiry, a rapid node switch or edits", async ctx => {
    const cron = "30 2 * * *";
    const {requests, tick, update} = mount(ctx, {cron});
    tick();
    await requests[0].answer({...sample(), checkedCron: cron});
    assert.equal(save().disabled, false);
    tick(300001);
    assert.equal(save().disabled, true);
    click(panel().querySelector("button"));
    tick();
    await requests[1].answer({state: "quiet", checkedCron: cron});
    assert.equal(save().disabled, false);
    update({node: 4});
    update({node: null});
    assert.equal(save().disabled, true);
    tick();
    changeRule("15 7 * * *");
    tick();
    changeRule(cron);
    tick();
    await requests[3].answer({state: "quiet", checkedCron: "15 7 * * *"});
    await requests[2].answer({state: "quiet", checkedCron: cron});
    assert.equal(save().disabled, true);
    await requests[4].answer({state: "busy"}, 503);
    assert.equal(save().disabled, true);
    click(panel().querySelector("button"));
    tick();
    await requests[5].answer({state: "quiet", checkedCron: cron});
    assert.equal(save().disabled, false);
    click(save());
    assert.equal(save().disabled, true);
    await requests[6].answer();
    await requests[7].answer();
    assert.deepEqual(requests.slice(6).map(r => [r.init.method, r.url, r.data.value]), [
        ["PATCH", "/api/config/cron", cron], ["PATCH", "/api/config/scheduleOffset", "false"]
    ]);
});

it("labels a valid limited forecast, permits saving that exact rule and invalidates it on edit", async ctx => {
    const cron = "30 2 29 3 *";
    const {requests, tick} = mount(ctx, {cron});
    tick();
    const limited = {...sample(314000000), state: "partial", checkedCron: cron, rounds: 1,
        runs: [{at: Date.parse("2026-03-29T01:30Z"), offset: -120}]};
    assert.equal(save().disabled, true);
    await requests[0].answer(limited);
    assert.equal(save().disabled, false);
    assert.ok(panel().textContent.includes(t("update.preview.partial")));
    assert.deepEqual(times().map(time => time.dateTime), ["2026-03-29T01:30:00.000Z"]);
    changeRule("30 2 31 3 *");
    assert.equal(save().disabled, true);
    assert.equal(times().length, 0);
    tick();
    await requests[1].answer(limited);
    assert.equal(save().disabled, true);
    assert.equal(times().length, 0);
    assert.ok(requests.every(request => request.init.method === "POST"));
});
