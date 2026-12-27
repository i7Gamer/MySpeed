import {afterEach, it} from "node:test";
import assert from "node:assert/strict";
import {act, cleanup, click, createElement as h, render, settle, window} from "../helpers/renderHarness.js";
import {useState} from "react";
import {stubHistoryRestoreStore} from "../helpers/historyRestoreStore.js";
import {MemoryRouter} from "react-router-dom";
import {t} from "i18next";
import StorageDialog from "@/common/components/StorageDialog";
import {AlertProvider} from "@/common/contexts/Alert";
import {ConfigProvider} from "@/common/contexts/Config";
import {NodeContext} from "@/common/contexts/Node";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {StatusContext} from "@/common/contexts/Status";
import {TargetsProvider} from "@/common/contexts/Targets";
import {SpeedtestProvider} from "@/common/contexts/Speedtests";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";

const noop = () => {};
const json = data => new Response(JSON.stringify(data));
const originalFetch = globalThis.fetch;
const originalReader = globalThis.FileReader;
const originalPick = window.HTMLInputElement.prototype.click;
const originalClick = window.HTMLAnchorElement.prototype.click;

afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    globalThis.FileReader = originalReader;
    window.HTMLInputElement.prototype.click = originalPick;
    window.HTMLAnchorElement.prototype.click = originalClick;
    globalThis.window = window;
});

const dialog = () => window.document.querySelector(".storage-dialog-wrapper");
const button = label => {
    const found = [...dialog().querySelectorAll("button")].find(element => element.textContent === label);
    assert.ok(found, label);
    return found;
};
const press = label => click(button(label));
const configure = () => press(t("storage.configuration"));
const custom = () => act(() => {
    const select = dialog().querySelector("select");
    select.value = "custom";
    select.dispatchEvent(new window.Event("change", {bubbles: true}));
});
const type = value => act(() => {
    const input = dialog().querySelector('input[type="number"]');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new window.Event("input", {bubbles: true}));
});
const drift = () => window.localStorage.setItem("currentNode", "9");

// Real dialog and refresh providers. Only the selected node, picker, download,
// navigation and HTTP boundary are controlled. No request reaches a server.
const mount = async (initialNode, {beforeOpen = noop, answer = noop, preferences = {}, fileData = {targets: []}} = {}) => {
    const calls = [], toasts = [], downloads = [], reloads = [], nodeUpdates = [];
    let select, open, picker;
    const location = {reload: () => reloads.push("reload")};
    globalThis.window = new Proxy(window, {get: (target, key) => {
        if (key === "location") return location;
        if (key === "URL") return URL;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
    }});
    window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
    window.HTMLInputElement.prototype.click = function () {
        if (this.type !== "file") return originalPick.call(this);
        picker = this;
    };
    globalThis.FileReader = class {
        readAsText() { this.result = JSON.stringify(fileData); this.onload(); }
    };
    window.localStorage.setItem("currentNode", String(initialNode));
    globalThis.fetch = async (url, {method, body}) => {
        calls.push({url, method, body});
        const override = answer(url, method);
        if (override) return override;
        if (url.endsWith("/storage")) return json({size: 1024, testCount: 34});
        if (url.endsWith("/config")) return json({viewMode: false, retentionDays: "365"});
        if (url.endsWith("/targets")) return json([{id: 1}]);
        return json([]);
    };
    const App = () => {
        const [node, change] = useState(initialNode);
        const [visible, show] = useState(false);
        select = change;
        open = show;
        return h(NodeContext.Provider, {value: [[], () => nodeUpdates.push("nodes"), node]},
            h(TargetsProvider, null, h(SpeedtestProvider, null, h(StorageDialog, {open: visible, onClose: noop}))));
    };
    render(h(MemoryRouter, null, h(AlertProvider, null,
        h(PreferencesContext.Provider, {value: [preferences, noop]},
            h(StatusContext.Provider, {value: [{running: false}]},
                h(ToastNotificationContext.Provider, {value: (...args) => toasts.push(args)},
                    h(ConfigProvider, null, h(App))))))));
    await settle();
    calls.length = 0;
    beforeOpen();
    await act(async () => open(true));
    return {
        calls, toasts, downloads, reloads, nodeUpdates,
        routes: () => calls.map(({method, url}) => method + " " + url),
        select: async node => act(async () => {
            window.localStorage.setItem("currentNode", String(node));
            select(node);
        }),
        pick: async () => act(async () => {
            Object.defineProperty(picker, "files", {value: [{}]});
            picker.onchange();
        })
    };
};

for (const [node, root] of [[7, "/api/nodes/7"], [0, "/api"]]) {
    it("keeps storage, clear and the list refresh on displayed node " + node, async () => {
        const view = await mount(node, {beforeOpen: drift});
        press(t("storage.delete"));
        assert.equal(view.calls.length, 1, "the first click only confirms intent");
        press(t("storage.confirm_delete"));
        await settle();
        assert.deepEqual(view.routes(), [
            "GET " + root + "/storage", "DELETE " + root + "/storage/tests/history",
            "GET " + root + "/speedtests?limit=30"
        ]);
        assert.equal(view.toasts[0][1], "green");
    });

    it("keeps a pending history deletion on " + node + " if the shared selection changes between clicks", async () => {
        const view = await mount(node);
        press(t("storage.delete"));
        drift();
        press(t("storage.confirm_delete"));
        await settle();
        assert.deepEqual(view.routes().slice(1), [
            "DELETE " + root + "/storage/tests/history", "GET " + root + "/speedtests?limit=30"
        ]);
    });

    it("pins custom retention and its config refresh to displayed node " + node, async () => {
        const view = await mount(node);
        custom();
        type("0013");
        drift();
        press(t("dialog.save"));
        await settle();
        assert.deepEqual(view.routes().slice(1), ["PATCH " + root + "/config/retentionDays", "GET " + root + "/config"]);
        assert.deepEqual(JSON.parse(view.calls[1].body), {value: "13"});
    });

    for (const action of ["import", "reset"]) {
        it("keeps config " + action + " on " + node + " without reloading into another tab's node", async () => {
            const view = await mount(node);
            configure();
            press(t("storage." + action));
            drift();
            if (action === "import") await view.pick();
            else press(t("storage.confirm_reset"));
            await settle();
            assert.deepEqual(view.routes().slice(1).sort(), [
                (action === "import" ? "PUT " : "DELETE ") + root + "/storage/config",
                "GET " + root + "/config", "GET " + root + "/targets"
            ].sort());
            assert.deepEqual(view.reloads, []);
            assert.equal(window.localStorage.getItem("currentNode"), "9");
        });
    }

    for (const type of ["CSV", "JSON", "settings"]) {
        it("downloads " + type + " from displayed node " + node, async () => {
            const view = await mount(node);
            if (type === "settings") {
                configure();
                click(dialog().querySelector('input[type="checkbox"]'));
            }
            drift();
            press(type === "settings" ? t("storage.export") : type);
            await settle();
            const path = type === "settings" ? "/config?includeSecrets=true" : "/tests/history/" + type.toLowerCase();
            assert.deepEqual(view.routes().slice(1), ["GET " + root + "/storage" + path]);
            assert.equal(view.downloads.length, 1);
        });
    }
}

it("keeps the follow-up list on the displayed node when a restore removes the selected target", async () => {
    let initial = true;
    const view = await mount(7, {
        preferences: {selectedTarget: 2, selectedTargetNode: 7},
        answer: url => url.endsWith("/targets") ? json(initial ? [{id: 1}, {id: 2}] : [{id: 1}]) : null
    });
    initial = false;
    configure();
    press(t("storage.import"));
    drift();
    await view.pick();
    await settle();
    assert.deepEqual(view.routes().filter(route => route.includes("/speedtests?")), [
        "GET /api/nodes/7/speedtests?limit=30"
    ]);
});

it("pins permission-change refreshes triggered by a local restore", async () => {
    let initial = true;
    const view = await mount(0, {answer: url => url.endsWith("/api/config") && !initial
        ? json({viewMode: true, retentionDays: "30"}) : null});
    initial = false;
    configure();
    press(t("storage.import"));
    drift();
    await view.pick();
    await settle();
    assert.ok(view.routes().includes("GET /api/speedtests?limit=30"));
    assert.ok(view.calls.every(call => !call.url.startsWith("/api/nodes/")));
});

it("retries a failed pinned local refresh locally when the browser comes back online", async () => {
    let unavailable = false;
    const view = await mount(0, {answer: url => unavailable && url === "/api/config"
        ? new Response(null, {status: 500}) : null});
    custom();
    type("42");
    drift();
    unavailable = true;
    press(t("dialog.save"));
    await settle();
    unavailable = false;
    await act(async () => window.dispatchEvent(new window.Event("online")));
    assert.deepEqual(view.routes().slice(1), [
        "PATCH /api/config/retentionDays", "GET /api/config", "GET /api/config"
    ]);
});

it("rejects partial numbers, signs, exponents, unsafe values and out-of-range retention without PATCH", async () => {
    const view = await mount(7);
    custom();
    for (const value of ["1e3", "1.5", "1.0", "-1", "-0", "+3", "", "10001", "9007199254740993"]) {
        type(value);
        const save = button(t("dialog.save"));
        assert.equal(save.disabled, true, value);
        click(save);
        assert.deepEqual(view.routes(), ["GET /api/nodes/7/storage"]);
    }
});

for (const value of ["0", "10000"]) it("saves the inclusive retention boundary " + value, async () => {
    const view = await mount(0);
    custom();
    type(value);
    press(t("dialog.save"));
    await settle();
    assert.deepEqual(view.calls.filter(call => call.method === "PATCH"), [
        {url: "/api/config/retentionDays", method: "PATCH", body: JSON.stringify({value})}
    ]);
});

it("discards the draft, both confirmations, secret opt-in and an unfinished picker on a displayed change", async () => {
    const view = await mount(7);
    custom();
    type("13");
    press(t("storage.delete"));
    await view.select(9);
    assert.ok(button(t("storage.delete")));
    assert.equal(dialog().querySelector('input[type="number"]'), null);
    configure();
    click(dialog().querySelector('input[type="checkbox"]'));
    press(t("storage.reset"));
    press(t("storage.import"));
    await view.select(7);
    assert.ok(button(t("storage.reset")));
    assert.equal(dialog().querySelector('input[type="checkbox"]').checked, false);
    await view.pick();
    assert.ok(view.calls.every(call => call.method === "GET"));
    assert.deepEqual(view.toasts, []);
    assert.deepEqual(view.reloads, []);
});

it("withholds the old retention until the newly displayed node answers", async () => {
    const pending = Promise.withResolvers();
    const view = await mount(7, {answer: url => url === "/api/nodes/9/config" ? pending.promise : null});
    await view.select(9);
    assert.equal(dialog().querySelector(".storage-retention-controls"), null);
    await act(async () => pending.resolve(json({viewMode: false, retentionDays: "13"})));
    assert.equal(dialog().querySelector('input[type="number"]').value, "13");
    assert.equal(button(t("dialog.save")).disabled, true);
});

it("does not show stale counts even after returning to the same node", async () => {
    const first = Promise.withResolvers();
    let pending = true;
    const view = await mount(7, {answer: url => {
        if (!url.endsWith("/storage")) return;
        if (pending) return first.promise;
        return json({size: 2048, testCount: 56});
    }});
    pending = false;
    await view.select(9);
    await view.select(7);
    await act(async () => first.resolve(json({size: 1024, testCount: 12})));
    assert.deepEqual(view.calls.filter(call => call.url.endsWith("/storage")).map(call => call.url), [
        "/api/nodes/7/storage", "/api/nodes/9/storage", "/api/nodes/7/storage"
    ]);
    assert.equal(dialog().querySelector(".storage-row-value").textContent, "56 " + t("storage.tests"));
});

for (const action of ["retention", "reset", "download"]) {
    it("ignores a late " + action + " response after a displayed node switch", async () => {
        const pending = Promise.withResolvers();
        const view = await mount(7, {answer: (url, method) =>
            method !== "GET" || url.endsWith("/history/json") ? pending.promise : null});
        if (action === "retention") {
            custom();
            type("90");
            press(t("dialog.save"));
        } else if (action === "reset") {
            configure();
            press(t("storage.reset"));
            press(t("storage.confirm_reset"));
        } else press("JSON");
        await view.select(9);
        const before = view.routes();
        await act(async () => pending.resolve(json({})));
        assert.deepEqual(view.routes(), before);
        assert.deepEqual(view.toasts, []);
        assert.deepEqual(view.reloads, []);
        assert.deepEqual(view.downloads, []);
        assert.ok(!dialog().classList.contains("dialog-hidden"));
    });
}

const dismissDuringFade = () => {
    const box = dialog();
    click(box.querySelector("[data-overlay-dismiss]"));
    assert.equal(dialog(), box, "keep the real dialog mounted while fading");
    assert.ok(box.classList.contains("dialog-hidden"));
};

it("does not start a settings import if the picker resolves during the close animation", async () => {
    const view = await mount(7);
    configure();
    press(t("storage.import"));
    dismissDuringFade();
    await view.pick();
    await settle();
    assert.ok(view.calls.every(call => call.method === "GET"));
    assert.deepEqual(view.toasts, []);
});

for (const sent of [false, true]) {
    it("handles history restore during the close animation (already sent: " + sent + ")", async () => {
        const store = stubHistoryRestoreStore();
        try {
            const held = Promise.withResolvers();
            const view = await mount(7, {
                fileData: [{type: "auto"}],
                answer: (url, method) => {
                    if (method === "GET" && url.includes("/history/import/"))
                        return sent ? json({state: "not-started"}) : held.promise;
                    if (method === "PUT" && url.endsWith("/history/import")) return held.promise;
                }
            });
            press(t("storage.import"));
            await view.pick();
            await settle();
            assert.ok(view.calls.some(call => call.method === "GET" && call.url.includes("/history/import/")));
            assert.equal(view.calls.filter(call => call.method === "PUT").length, Number(sent));
            dismissDuringFade();
            await act(async () => held.resolve(json(sent
                ? {state: "complete", total: 1, imported: 1, skipped: 0}
                : {state: "not-started"})));
            await settle();
            assert.equal(view.calls.filter(call => call.method === "PUT").length, Number(sent));
            assert.equal([...store.records.values()].some(record => record.state === "acknowledged"), sent);
            assert.deepEqual(view.toasts, []);
            assert.equal(view.routes().filter(route => route === "GET /api/nodes/7/speedtests?limit=30").length,
                Number(sent), "a committed restore still refreshes the list behind the closed dialog");
        } finally {
            store.restore();
        }
    });
}

for (const leaves of [false, true]) {
    it("refreshes a cleared history after the dialog closed, only on its own node (node left: " + leaves + ")", async () => {
        const held = Promise.withResolvers();
        const view = await mount(7, {answer: (url, method) => method === "DELETE" ? held.promise : null});
        press(t("storage.delete"));
        press(t("storage.confirm_delete"));
        dismissDuringFade();
        if (leaves) await view.select(9);
        const before = view.routes();
        await act(async () => held.resolve(json({})));
        await settle();
        assert.deepEqual(view.routes().slice(before.length),
            leaves ? [] : ["GET /api/nodes/7/speedtests?limit=30"]);
        assert.deepEqual(view.toasts, []);
    });
}

it("leaves the list alone when clearing the history fails after the dialog closed", async () => {
    const held = Promise.withResolvers();
    const view = await mount(7, {answer: (url, method) => method === "DELETE" ? held.promise : null});
    press(t("storage.delete"));
    press(t("storage.confirm_delete"));
    dismissDuringFade();
    const before = view.routes();
    await act(async () => held.resolve(new Response(null, {status: 500})));
    await settle();
    assert.deepEqual(view.routes(), before);
    assert.deepEqual(view.toasts, []);
});

// Each write is held at the server while its dialog closes.
const LATE_SETTINGS = {
    retention: async () => {
        custom();
        type("90");
        press(t("dialog.save"));
    },
    import: async view => {
        configure();
        press(t("storage.import"));
        await view.pick();
    },
    reset: async () => {
        configure();
        press(t("storage.reset"));
        press(t("storage.confirm_reset"));
    }
};
const committedOnly = () => new Response(
    JSON.stringify({committed: true, scheduleApplied: false}), {status: 500});
const refused = () => new Response(JSON.stringify({}), {status: 500});

const finishAfterClose = async (action, node, response, leaves) => {
    const held = Promise.withResolvers();
    const view = await mount(node, {answer: (url, method) => method !== "GET" ? held.promise : null});
    await LATE_SETTINGS[action](view);
    await settle();
    assert.equal(view.calls.filter(call => call.method !== "GET").length, 1, "the write was sent");
    dismissDuringFade();
    if (leaves) await view.select(9);
    await settle();
    const before = view.calls.length;
    await act(async () => held.resolve(response));
    await settle();
    assert.deepEqual(view.toasts, []);
    assert.deepEqual(view.reloads, [], "a closed dialog must not reload the page under the reader");
    return {routes: view.routes().slice(before).sort(), nodeUpdates: view.nodeUpdates.length};
};

for (const [node, root] of [[7, "/api/nodes/7"], [0, "/api"]]) {
    for (const [action, respond, name] of [
        ["retention", () => json({}), "saved retention"],
        ["import", () => json({}), "settings import"],
        ["import", committedOnly, "settings import whose schedule failed"],
        ["reset", () => json({}), "factory reset"]
    ]) {
        const replaces = action !== "retention";
        const localNodes = Number(replaces && node === 0);

        it("applies a " + name + " that lands after the dialog closed on node " + node, async () => {
            assert.deepEqual(await finishAfterClose(action, node, respond(), false), {
                routes: ["GET " + root + "/config", ...(replaces ? ["GET " + root + "/targets"] : [])],
                nodeUpdates: localNodes
            });
        });

        it("keeps a late " + name + " on node " + node + " away from the node now displayed", async () => {
            assert.deepEqual(await finishAfterClose(action, node, respond(), true),
                {routes: [], nodeUpdates: localNodes});
        });
    }

    for (const action of Object.keys(LATE_SETTINGS)) {
        it("refreshes nothing when a late " + action + " is refused on node " + node, async () => {
            assert.deepEqual(await finishAfterClose(action, node, refused(), false), {routes: [], nodeUpdates: 0});
        });
    }
}

it("shows imported settings behind the open dialog when only their schedule failed", async () => {
    const view = await mount(7, {answer: (url, method) => method === "PUT" ? committedOnly() : null});
    await LATE_SETTINGS.import(view);
    await settle();
    assert.deepEqual(view.toasts, [[t("storage.import_config_schedule_pending"), "orange"]]);
    assert.deepEqual(view.routes().slice(-2).sort(), ["GET /api/nodes/7/config", "GET /api/nodes/7/targets"]);
    assert.deepEqual(view.reloads, []);
    assert.ok(!dialog().classList.contains("dialog-hidden"));
});
