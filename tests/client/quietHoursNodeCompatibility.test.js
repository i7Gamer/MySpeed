import {afterEach, it} from "node:test";
import assert from "node:assert/strict";
import {readFileSync, readdirSync} from "node:fs";
import {useState} from "react";
import {act, cleanup, click, createElement as h, render, window} from "../helpers/renderHarness.js";
import {t} from "i18next";
import {PauseDialog} from "@/common/components/PauseDialog/PauseDialog";
import {ConfigContext} from "@/common/contexts/Config";
import {NodeContext} from "@/common/contexts/Node";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {readStored, removeStored, writeStored} from "@/common/utils/Storage";

const ORIGINAL_DASHBOARD = {quietHoursStart: "23:00", quietHoursEnd: "08:00", timezone: "Etc/UTC"};
const REMOTE_WINDOW = {quietHoursStart: "22:00", quietHoursEnd: "07:00", timezone: "Europe/Zurich"};
const REMOTE = 7;
const OTHER = 8;
const LOCAL = 0;
const path = node => node === LOCAL ? "/api/config/quietHours" : "/api/nodes/" + node + "/config/quietHours";
const json = (body, status = 200) => new Response(JSON.stringify(body),
    {status, headers: {"content-type": "application/json"}});
const modern = () => json({atomicQuietHours: true, ...REMOTE_WINDOW});
const legacy = () => json({message: "Route not found"}, 404);
const noop = () => {};
const originalFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
    removeStored("currentNode");
});

const mount = (probe, {initialNode = REMOTE, save = () => json({scheduleApplied: true})} = {}) => {
    const seen = {requests: [], toasts: [], reloads: 0};
    const requestHeader = (method, url) => ({method, url});
    globalThis.fetch = async (url, init) => {
        const method = init.method;
        const entry = requestHeader(method, String(url));
        if (method === "GET") {
            seen.requests.push({...entry, cache: init.cache});
            if (String(url).endsWith("/quietHours")) return probe(String(url));
            // What the old component used after a refused mutation: config
            // can be real without saying anything about the grouped endpoint.
            return json(ORIGINAL_DASHBOARD);
        }
        const body = JSON.parse(init.body);
        seen.requests.push({...entry, body});
        return save(String(url), body);
    };

    let setNode;
    const Host = () => {
        const [node, update] = useState(initialNode);
        setNode = update;
        return h(ConfigContext.Provider, {value: [ORIGINAL_DASHBOARD, () => seen.reloads++, async () => ORIGINAL_DASHBOARD]},
            h(NodeContext.Provider, {value: [[], noop, node]},
                h(PreferencesContext.Provider, {value: [{}, noop]},
                    h(ToastNotificationContext.Provider, {value: (...toast) => seen.toasts.push(toast)},
                        h(PauseDialog, {open: true, onClose: noop})))));
    };
    writeStored("currentNode", initialNode);
    render(h(Host));
    const dialog = () => window.document.querySelector(".pause-dialog");
    const button = () => dialog().querySelector(".pause-quiet-save");
    return {
        seen,
        dialog,
        button,
        open: async () => act(async () => click([...dialog().querySelectorAll("button")]
            .find(option => option.textContent === t("pause.quiet_hours")))),
        select: async node => act(async () => {
            writeStored("currentNode", node);
            setNode(node);
        }),
        trySave: async () => act(async () => { if (button()) click(button()); }),
        patches: () => seen.requests.filter(entry => entry.method === "PATCH"),
        probes: () => seen.requests.filter(entry => entry.method === "GET").map(entry => entry.url)
    };
};

it("never turns a legacy node's missing grouped capability into a mutation", async () => {
    const view = mount(legacy, {save: () => json({message: "No value provided"}, 400)});
    await view.open();
    await view.trySave();
    assert.deepEqual(view.patches(), []);
    assert.deepEqual(view.probes(), [path(REMOTE)]);
    assert.match(view.dialog().textContent, /own dashboard/i);
    assert.match(view.dialog().textContent, /update/i);
    assert.equal(view.seen.reloads, 0);
});

for (const [name, probe] of [
    ["a truthy but not affirmative capability", () => json({atomicQuietHours: "true", ...REMOTE_WINDOW})],
    ["a login page from a proxy", () => new Response("<!doctype html><h1>Sign in</h1>", {
        headers: {"content-type": "text/html"}})],
    ["an upstream outage with a shaped body", () => json({atomicQuietHours: true, ...REMOTE_WINDOW}, 503)],
    ["a dropped probe", () => { throw new Error("probe did not finish"); }]
]) it("does not send any mutation after " + name, async () => {
    const view = mount(probe);
    await view.open();
    await view.trySave();
    assert.deepEqual(view.patches(), []);
    assert.match(view.dialog().textContent, /own dashboard/i);
    assert.equal(view.seen.reloads, 0);
});

it("uses the selected node's stored values and sends only its grouped PATCH", async () => {
    const view = mount(modern);
    await view.open();
    assert.equal(view.dialog().querySelector(".timezone-select").value, REMOTE_WINDOW.timezone);
    await view.trySave();
    assert.deepEqual(view.seen.requests, [
        {method: "GET", url: path(REMOTE), cache: "no-store"},
        {method: "PATCH", url: path(REMOTE), body: REMOTE_WINDOW}
    ]);
    assert.deepEqual(view.seen.toasts.map(([, colour]) => colour), ["green"]);
});

it("drops a former node's positive reply when the selected node changes during the probe", async () => {
    const held = Promise.withResolvers();
    const view = mount(url => url === path(REMOTE) ? held.promise : legacy());
    await view.open();
    await view.select(OTHER);
    await act(async () => held.resolve(modern()));
    await view.trySave();
    assert.deepEqual(view.patches(), []);
    assert.deepEqual(view.probes(), [path(REMOTE), path(OTHER)]);
    assert.match(view.dialog().textContent, /own dashboard/i);
    assert.deepEqual(view.seen.toasts, []);
});

it("remains bound to the displayed node even if another tab has changed the stored target", async () => {
    const view = mount(modern, {initialNode: LOCAL});
    await view.open();
    // This tab's NodeContext still displays Local. The API helper originally
    // looked at storage again and could send a checked local edit elsewhere.
    writeStored("currentNode", REMOTE);
    assert.equal(readStored("currentNode"), String(REMOTE));
    await view.trySave();
    assert.deepEqual(view.patches(), [{method: "PATCH", url: path(LOCAL), body: REMOTE_WINDOW}]);
    assert.deepEqual(view.probes(), [path(LOCAL)]);
});

it("never falls back to legacy writes after a modern grouped request is rejected", async () => {
    const view = mount(modern, {save: () => json({message: "Write refused"}, 400)});
    await view.open();
    await view.trySave();
    assert.deepEqual(view.patches(), [{method: "PATCH", url: path(REMOTE), body: REMOTE_WINDOW}]);
    assert.deepEqual(view.probes(), [path(REMOTE), path(REMOTE)]);
    assert.deepEqual(view.seen.toasts.map(([, colour]) => colour), ["red"]);
});

it("disarms Save when the selected node loses grouped writes, until a fresh read proves support", async () => {
    let ready = true;
    const view = mount(() => ready ? modern() : legacy(), {
        save: () => ready ? json({scheduleApplied: true}) : json({message: "No value provided"}, 400)
    });
    await view.open();
    assert.equal(view.button().disabled, false);

    // The first request can race a rollback, but the endpoint's own 404 on
    // recovery must disarm the stale editor before another Save.
    ready = false;
    await view.trySave();
    assert.deepEqual(view.probes(), [path(REMOTE), path(REMOTE)]);
    await view.trySave();
    const write = {method: "PATCH", url: path(REMOTE), body: REMOTE_WINDOW};
    assert.deepEqual(view.patches(), [write], "only the original grouped write may reach the rolled-back node");
    assert.equal(view.button(), null);
    assert.match(view.dialog().textContent, /own dashboard/i);
    assert.match(view.dialog().textContent, /update/i);

    const retry = async () => {
        const button = [...view.dialog().querySelectorAll("button")]
            .find(option => option.textContent === t("dialog.retry"));
        assert.ok(button);
        await act(async () => click(button));
    };
    await retry();
    await view.trySave();
    assert.equal(view.button(), null, "a retry that still sees an older node must not re-enable Save");
    assert.deepEqual(view.patches(), [write]);
    ready = true;
    await retry();
    assert.deepEqual(view.patches(), [write], "Retry must only read; it cannot re-submit the failed save");
    assert.deepEqual(view.probes(), [path(REMOTE), path(REMOTE), path(REMOTE), path(REMOTE)]);
    await view.trySave();
    assert.deepEqual(view.patches(), [write, write]);
});

it("a slow missing-capability recovery does not disarm the next selected node", async () => {
    const recovery = Promise.withResolvers();
    let reads = 0;
    const view = mount(url => url === path(REMOTE) && reads++ > 0 ? recovery.promise : modern(), {
        save: url => url === path(REMOTE) ? json({message: "No value provided"}, 400) : json({scheduleApplied: true})
    });
    await view.open();
    await view.trySave();
    assert.deepEqual(view.probes(), [path(REMOTE), path(REMOTE)]);

    await view.select(OTHER);
    await act(async () => recovery.resolve(legacy()));
    assert.equal(view.button().disabled, false, "the next node has its own affirmative capability");
    assert.doesNotMatch(view.dialog().textContent, /own dashboard/i);
    await view.trySave();
    assert.deepEqual(view.patches(), [REMOTE, OTHER].map(node =>
        ({method: "PATCH", url: path(node), body: REMOTE_WINDOW})));
    assert.deepEqual(view.probes(), [path(REMOTE), path(REMOTE), path(OTHER)]);
});

it("checks again without changing anything, so an upgraded node becomes editable", async () => {
    let ready = false;
    const view = mount(() => ready ? modern() : legacy());
    await view.open();
    assert.deepEqual(view.patches(), []);
    const retry = [...view.dialog().querySelectorAll("button")].find(option => option.textContent === t("dialog.retry"));
    assert.ok(retry, "an unavailable node should offer a safe read-only retry");
    ready = true;
    await act(async () => click(retry));
    assert.deepEqual(view.patches(), []);
    await view.trySave();
    assert.deepEqual(view.patches(), [{method: "PATCH", url: path(REMOTE), body: REMOTE_WINDOW}]);
    assert.deepEqual(view.probes(), [path(REMOTE), path(REMOTE)]);
});

it("drops the former node's write result and recovery after a switch", async () => {
    const held = Promise.withResolvers();
    const view = mount(url => url === path(REMOTE) ? modern() : legacy(), {save: () => held.promise});
    await view.open();
    await view.trySave();
    assert.equal(view.patches().length, 1, "the original node must have a write in flight");
    await view.select(OTHER);
    await act(async () => held.resolve(json({message: "Write refused"}, 400)));
    await view.trySave();
    assert.deepEqual(view.patches(), [{method: "PATCH", url: path(REMOTE), body: REMOTE_WINDOW}]);
    assert.deepEqual(view.probes(), [path(REMOTE), path(OTHER)]);
    assert.deepEqual(view.seen.toasts, []);
    assert.equal(view.seen.reloads, 0);
    assert.match(view.dialog().textContent, /own dashboard/i);
});

it("ships legacy-node guidance in every supported locale", () => {
    const directory = new URL("../../client/public/assets/locales/", import.meta.url);
    const files = readdirSync(directory).filter(file => file.endsWith(".json"));
    assert.ok(files.length > 1);
    for (const file of files) {
        const locale = JSON.parse(readFileSync(new URL(file, directory), "utf8"));
        assert.equal(typeof locale.pause?.quiet_hours_unavailable, "string", file);
        assert.ok(locale.pause.quiet_hours_unavailable.trim(), file);
    }
});
