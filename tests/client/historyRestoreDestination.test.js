import {afterEach, it} from "node:test";
import assert from "node:assert/strict";
import {act, cleanup, click, createElement as h, render, window} from "../helpers/renderHarness.js";
import {useState} from "react";
import {stubHistoryRestoreStore} from "../helpers/historyRestoreStore.js";
import HistoryStorage from "@/common/components/StorageDialog/tabs/Speedtests";
import {AlertProvider} from "@/common/contexts/Alert";
import {ConfigContext} from "@/common/contexts/Config";
import {NodeContext} from "@/common/contexts/Node";
import {SpeedtestContext} from "@/common/contexts/Speedtests";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {t} from "i18next";
import {restoreHistoryFile} from "@/common/utils/HistoryRestore";

const originalFetch = globalThis.fetch;
const originalPicker = window.HTMLInputElement.prototype.click;
const originalReader = globalThis.FileReader;
const noop = () => {};
const json = body => new Response(JSON.stringify(body));
let store;

afterEach(() => {
    globalThis.fetch = originalFetch;
    window.HTMLInputElement.prototype.click = originalPicker;
    globalThis.FileReader = originalReader;
    store?.restore();
    store = undefined;
    cleanup();
});

const mountImports = ({
    initialNode = 7,
    onPick = noop,
    probe = () => json({state: "not-started"}),
    payload = [{type: "auto"}],
    receipt = {state: "complete", total: 1, imported: 1, skipped: 0}
} = {}) => {
    store = stubHistoryRestoreStore();
    const calls = [], toasts = [], reloads = [];
    let setNode;
    let putResponse = () => json(receipt);
    globalThis.fetch = async (url, {method, headers}) => {
        calls.push({url: String(url), method, id: headers["X-MySpeed-History-Import"]});
        return method === "GET" ? probe() : putResponse();
    };
    window.HTMLInputElement.prototype.click = function (...args) {
        if (this.type !== "file") return originalPicker.apply(this, args);
        onPick();
        const file = new window.File([JSON.stringify(payload)], "fixture.json", {type: "application/json"});
        Object.defineProperty(this, "files", {value: [file]});
        this.dispatchEvent(new window.Event("change"));
    };
    const App = () => {
        const [node, changeNode] = useState(initialNode);
        setNode = changeNode;
        return h(NodeContext.Provider, {value: [[], noop, node]},
            h(ConfigContext.Provider, {value: [{retentionDays: "365"}, noop]},
                h(SpeedtestContext.Provider, {value: {reloadTests: options => reloads.push(options)}},
                    h(ToastNotificationContext.Provider, {value: (...args) => toasts.push(args)},
                        h(HistoryStorage, {tests: 0, close: noop})))));
    };

    const view = render(h(AlertProvider, null, h(App)));
    const button = [...view.container.querySelectorAll("button")].find(item => item.textContent === t("storage.import"));
    assert.ok(button);
    return {
        calls, toasts, reloads, button,
        setPutResponse: response => { putResponse = response; },
        selectNode: node => act(() => setNode(node)),
        pick: async () => {
            const read = Promise.withResolvers();
            globalThis.FileReader = class extends window.FileReader {
                constructor() {
                    super();
                    this.addEventListener("loadend", () => read.resolve(), {once: true});
                }
            };
            await act(async () => {
                click(button);
                await read.promise;
            });
        }
    };
};

const confirmation = () => window.document.querySelector('[role="dialog"][aria-label]');
const respond = async (label) => {
    const current = confirmation();
    assert.ok(current, "a decision must be shown before the file is uploaded again");
    const button = [...current.querySelectorAll(".dialog-btn")].find(item => item.textContent === label);
    assert.ok(button);
    click(button);
    // jsdom does not run CSS animations; the real alert resolves when fade-out ends.
    await act(async () => current.dispatchEvent(new window.AnimationEvent("animationend", {
        bubbles: true, animationName: "fadeOut"
    })));
};

it("imports the file on the node displayed when the user opened the picker", {timeout: 5_000}, async () => {
    window.localStorage.setItem("currentNode", "7");
    const view = mountImports({onPick: () => {
        // Another tab changes the shared preference while the picker is open;
        // the visible NodeContext still points at the original node.
        window.localStorage.setItem("currentNode", "9");
    }});
    await view.pick();
    assert.equal(view.toasts[0]?.[1], "green");
    assert.deepEqual(view.calls.map(call => call.method), ["GET", "PUT"]);
    assert.ok(view.calls[0].url.startsWith("/api/nodes/7/storage/tests/history/import/"));
    assert.equal(view.calls[1].url, "/api/nodes/7/storage/tests/history/import");
    assert.deepEqual(view.reloads, [{node: 7}]);
});

it("keeps a displayed empty local node local when another tab selects a remote node", async () => {
    const view = mountImports({initialNode: "", onPick: () => window.localStorage.setItem("currentNode", "9")});
    await view.pick();
    assert.deepEqual(view.calls.map(({url}) => url), [
        `/api/storage/tests/history/import/${view.calls[1].id}`, "/api/storage/tests/history/import"
    ]);
    assert.equal(view.toasts[0]?.[1], "green");
    assert.deepEqual(view.reloads, [{node: 0}]);
});

it("does not start a restore after the picker outlives the displayed node", async () => {
    const view = mountImports();
    let picker;
    window.HTMLInputElement.prototype.click = function () { picker = this; };
    click(view.button);
    await view.selectNode(9);
    globalThis.FileReader = class {
        readAsText() { this.result = "[]"; this.onload(); }
    };
    await act(async () => {
        Object.defineProperty(picker, "files", {value: [{}]});
        picker.onchange();
    });
    assert.deepEqual(view.calls, []);
    assert.deepEqual(view.reloads, []);
    assert.deepEqual(view.toasts, []);
});

it("does not start an upload if the displayed node changed during the receipt probe", async () => {
    const probe = Promise.withResolvers();
    const view = mountImports({probe: () => probe.promise});
    await view.pick();
    assert.equal(view.calls[0].method, "GET");
    await view.selectNode(9);
    await act(async () => probe.resolve(json({state: "not-started"})));
    assert.equal(view.calls.length, 1);
    assert.deepEqual(view.reloads, []);
    assert.deepEqual(view.toasts, []);
});

it("asks for a node update without uploading to the legacy writer when the receipt probe is missing", async () => {
    const view = mountImports({probe: () => new Response(null, {status: 404})});
    await view.pick();
    assert.deepEqual(view.calls.map(({method}) => method), ["GET"]);
    assert.deepEqual(view.toasts, [[t("storage.import_test_update_required"), "red"]]);
    assert.deepEqual(view.reloads, []);
});

it("warns about duplicates, does nothing on dismissal, and imports again only after a named confirmation", {timeout: 5_000}, async () => {
    const view = mountImports();
    await view.pick();
    assert.equal(view.calls.length, 2);
    await view.pick();
    const dialog = confirmation();
    assert.ok(dialog, "selecting the already-acknowledged file must not upload it");
    assert.equal(dialog.getAttribute("aria-label"), t("storage.import_again"));
    const warning = dialog.querySelector(".dialog-description");
    assert.equal(warning.textContent, t("storage.import_again_warning"));
    assert.ok(warning.id && window.document.getElementById(dialog.getAttribute("aria-describedby")) === warning,
        "the accessible description names the very same visible duplicate warning");
    assert.equal(view.calls.length, 2);
    await respond(t("dialog.close"));
    assert.equal(confirmation(), null);
    assert.equal(window.document.activeElement, view.button, "focus returns to the now-enabled Import button");
    assert.equal(view.calls.length, 2);
    assert.equal(view.reloads.length, 1);
    assert.equal(view.toasts.length, 1);

    await view.pick();
    await respond(t("storage.import_again"));
    assert.deepEqual(view.calls.map(call => call.method), ["GET", "PUT", "GET", "PUT"]);
    assert.equal(view.calls[3].url, view.calls[1].url, "same previously displayed destination");
    assert.notEqual(view.calls[3].id, view.calls[1].id, "this is a deliberate new operation");
    assert.equal(view.toasts[1]?.[1], "green");
});

it("does not use an open repeat confirmation after the displayed node changes", {timeout: 5_000}, async () => {
    const view = mountImports();
    await view.pick();
    await view.pick();
    const stale = confirmation();
    assert.ok(stale);
    const repeat = stale.querySelector(".dialog-btn:last-child");
    await view.selectNode(9);
    assert.equal(confirmation(), null, "the old confirmation is dismissed on switch");
    click(repeat);
    await act(async () => stale.dispatchEvent(new window.AnimationEvent("animationend", {
        bubbles: true, animationName: "fadeOut"
    })));
    assert.equal(view.calls.length, 2, "neither destination should receive an obsolete confirmation");
    assert.equal(view.reloads.length, 1);
});

it("reports a repeat confirmation superseded by another tab without trying that tab's write", {timeout: 5_000}, async () => {
    const view = mountImports();
    await view.pick();
    await view.pick();
    assert.ok(confirmation());
    const samePayload = [{type: "auto"}], sameNode = 7;
    const otherTab = await restoreHistoryFile(samePayload, sameNode);
    assert.equal(otherTab.state, "confirmation-required");
    assert.equal((await restoreHistoryFile(samePayload, sameNode, otherTab.confirmation)).state, "complete");
    assert.equal(view.calls.length, 4);

    await respond(t("storage.import_again"));
    assert.equal(view.calls.length, 4, "the stale choice checked neither the old nor the newer operation");
    assert.equal(view.toasts.length, 2);
    assert.deepEqual(view.toasts.at(-1), [t("storage.import_confirmation_expired"), "orange"]);
    assert.equal(view.reloads.length, 1);
    assert.equal(window.document.activeElement, view.button);
});

it("shows exact imported and skipped counts from the server on both first import and confirmed repeat", {timeout: 5_000}, async () => {
    const payload = [{type: "auto"}, {type: "manual"}, {unusable: true}];
    const receipt = {state: "complete", total: 3, imported: 2, skipped: 1};
    const view = mountImports({payload, receipt});
    const expected = [t("storage.tests_imported_partial", {imported: 2, skipped: 1}), "orange"];

    await view.pick();
    assert.deepEqual(view.toasts.map(toast => toast.slice(0, 2)), [expected]);
    await view.pick();
    assert.deepEqual(view.toasts.map(toast => toast.slice(0, 2)), [expected]);
    await respond(t("storage.import_again"));
    assert.deepEqual(view.toasts.map(toast => toast.slice(0, 2)), [expected, expected]);
    assert.equal(view.reloads.length, 2);
});

it("defaults the hard-to-undo repeat dialog to its least-destructive action", {timeout: 5_000}, async () => {
    const view = mountImports();
    await view.pick();
    await view.pick();
    const dialog = confirmation();
    assert.equal(dialog?.getAttribute("aria-label"), t("storage.import_again"));
    const decline = dialog.querySelector(".dialog-buttons .dialog-secondary");
    assert.equal(decline.textContent, t("dialog.close"));
    assert.ok(window.document.activeElement === decline, "Enter on open should cancel, not start another import");
    await respond(t("dialog.close"));
    assert.deepEqual(view.calls.map(call => call.method), ["GET", "PUT"]);
    assert.equal(window.document.activeElement, view.button);
});

it("does not change the default action of the safe resume dialog", {timeout: 5_000}, async () => {
    const view = mountImports();
    await view.pick();
    await view.pick();
    view.setPutResponse(() => new Response(null, {status: 503}));
    await respond(t("storage.import_again"));
    assert.deepEqual(view.toasts.at(-1), [t("storage.import_test_retry"), "orange"]);
    const count = view.calls.length;
    await view.pick();
    const dialog = confirmation();
    assert.equal(dialog?.getAttribute("aria-label"), t("storage.import_resume"));
    assert.equal(dialog.getAttribute("aria-describedby"), null, "the opt-in is only on the repeat warning");
    assert.equal(window.document.activeElement, dialog.querySelector(".dialog-buttons .dialog-btn:last-child"));
    assert.equal(window.document.activeElement.textContent, t("storage.import_resume"));
    assert.equal(view.calls.length, count);
    await respond(t("dialog.close"));
});
