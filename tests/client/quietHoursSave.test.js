import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {act, cleanup, click, createElement as h, render, window} from "../helpers/renderHarness.js";
import {t} from "i18next";
import {PauseDialog} from "@/common/components/PauseDialog/PauseDialog";
import {ConfigContext} from "@/common/contexts/Config";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";

/**
 * Change both times so stale context, the requested window and a partially
 * written server window remain distinguishable when a failed save re-reads.
 */
const CONTEXT = {quietHoursStart: "23:00", quietHoursEnd: "08:00", timezone: "Europe/Berlin"};

const originalFetch = globalThis.fetch;
const noop = () => {};
const response = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: {"content-type": "application/json"}
});
afterEach(() => { globalThis.fetch = originalFetch; cleanup(); });

const mountDialog = async ({refuse = false, reread, waitForWrite, scheduleApplied = true} = {}) => {
    const seen = {patches: [], toasts: [], probes: 0, reads: 0, reloads: 0};
    const stored = {...CONTEXT};
    globalThis.fetch = async (url, init = {}) => {
        if (init.method === "PATCH") {
            const body = JSON.parse(init.body);
            seen.patches.push({url: String(url), body});
            await waitForWrite?.();
            if (refuse) return response({message: "Write refused"}, 403);
            Object.assign(stored, body);
            return response({scheduleApplied});
        }
        assert.equal(String(url), "/api/config/quietHours");
        assert.equal(init.cache, "no-store");
        const report = () => response({atomicQuietHours: true, ...stored});
        if (seen.probes++ === 0) return report();
        seen.reads++;
        return reread ? reread() : report();
    };
    render(h(ConfigContext.Provider, {value: [CONTEXT, () => seen.reloads++]},
        h(PreferencesContext.Provider, {value: [{}, noop]},
            h(ToastNotificationContext.Provider, {value: (...args) => seen.toasts.push(args)},
                h(PauseDialog, {open: true, onClose: noop})))));
    const dialog = window.document.querySelector(".pause-dialog");
    await act(async () => click([...dialog.querySelectorAll("button")]
        .find(button => button.textContent === t("pause.quiet_hours"))));
    return {seen, stored, dialog, save: () => dialog.querySelector(".pause-quiet-save")};
};

const editField = async (element, value) => {
    const prototype = element.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    await act(async () => {
        Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
        element.dispatchEvent(new window.Event(element.tagName === "SELECT" ? "change" : "input", {bubbles: true}));
    });
};
const timeFields = dialog => [...dialog.querySelectorAll(".pause-quiet-range input")];
const editWindow = async (view, start = "22:00", end = "07:00") => {
    const [from, until] = timeFields(view.dialog);
    await editField(from, start);
    await editField(until, end);
};
const saveWindow = async view => { await act(async () => click(view.save())); };
const windowWrite = (timezone = CONTEXT.timezone) => ({
    url: "/api/config/quietHours",
    body: {quietHoursStart: "22:00", quietHoursEnd: "07:00", timezone}
});

describe("saving quiet hours through the rendered dialog", () => {
    it("does not leave the zone changed when a window write is refused", async () => {
        const view = await mountDialog({refuse: true});
        await editWindow(view);
        await editField(view.dialog.querySelector(".timezone-select"), "Europe/Paris");
        await saveWindow(view);
        assert.deepEqual(view.stored, CONTEXT,
            "the window's timezone changed behind a failed save");
        assert.equal(view.dialog.querySelector(".timezone-select").value, CONTEXT.timezone);
        assert.deepEqual(view.seen.toasts.map(([, colour]) => colour), ["red"]);
        assert.deepEqual(view.seen.patches, [windowWrite("Europe/Paris")]);
        assert.deepEqual(timeFields(view.dialog).map(field => field.value), [CONTEXT.quietHoursStart, CONTEXT.quietHoursEnd]);
        assert.equal(view.seen.reads, 1);
        assert.equal(view.seen.reloads, 1);
        assert.equal(view.save().disabled, false);
    });

    it("submits one checked request with both endpoints and its timezone", async () => {
        const view = await mountDialog();
        await editWindow(view);
        await saveWindow(view);
        assert.deepEqual(view.seen.patches, [windowWrite()]);
        assert.deepEqual(view.seen.toasts.map(([, colour]) => colour), ["green"]);
        assert.equal(view.seen.reloads, 1);
        assert.equal(view.seen.reads, 0);
        assert.equal(view.save().disabled, false);
    });

    it("includes the selected timezone in that same request", async () => {
        const view = await mountDialog();
        await editWindow(view);
        await editField(view.dialog.querySelector(".timezone-select"), "Europe/Paris");
        await saveWindow(view);
        assert.deepEqual(view.seen.patches, [windowWrite("Europe/Paris")]);
        assert.deepEqual(view.seen.toasts.map(([, colour]) => colour), ["green"]);
    });

    it("distinguishes committed settings from a refused scheduler refresh", async () => {
        const view = await mountDialog({scheduleApplied: false});
        await editWindow(view);
        await editField(view.dialog.querySelector(".timezone-select"), "Europe/Paris");
        await saveWindow(view);
        assert.deepEqual(view.stored, windowWrite("Europe/Paris").body);
        assert.equal(view.seen.reloads, 1);
        assert.deepEqual(view.seen.toasts.map(([message, colour]) => [message, colour]),
            [[t("update.quiet_hours_schedule_pending"), "orange"]]);
        assert.equal(view.save().disabled, false);
    });

    for (const [name, reread] of [
        ["a refusal body", () => response({message: "Unauthorized"}, 401)],
        ["an outage", () => response({message: "Not available"}, 503)],
        ["a gateway's HTML 404", () => new Response("<h1>Not found</h1>", {
            status: 404, headers: {"content-type": "text/html"}})],
        ["a 404 that does not identify a missing route", () => response({message: "Node not found"}, 404)],
        ["invalid JSON", () => new Response("not JSON")],
        ["a dropped connection", () => { throw new Error("Network unavailable"); }]
    ]) it(`keeps edited fields when the re-read returns ${name}`, async () => {
        const view = await mountDialog({refuse: true, reread});
        await editWindow(view);
        await saveWindow(view);
        assert.deepEqual(timeFields(view.dialog).map(field => field.value), ["22:00", "07:00"]);
        assert.equal(view.seen.reads, 1);
        assert.equal(view.seen.reloads, 1);
        assert.deepEqual(view.seen.toasts.map(([, colour]) => colour), ["red"]);
        assert.equal(view.save().disabled, false);
        assert.doesNotMatch(view.dialog.textContent, /own dashboard/i);
    });

    it("disables Save for an incomplete window", async () => {
        const view = await mountDialog();
        await editWindow(view, "22:00", "");
        assert.equal(view.save().disabled, true);
        await saveWindow(view);
        assert.deepEqual(view.seen.patches, []);
        assert.deepEqual(view.seen.toasts, []);
        assert.equal(view.seen.reloads, 0);
    });

    it("disables Save while writes are pending and prevents another request chain", async () => {
        let finish;
        const pending = new Promise(resolve => { finish = resolve; });
        const view = await mountDialog({waitForWrite: () => pending});
        await editWindow(view);
        await saveWindow(view);
        assert.equal(view.save().disabled, true);
        await saveWindow(view);
        assert.deepEqual(view.seen.patches, [windowWrite()]);
        await act(async () => finish());
        assert.deepEqual(view.seen.patches, [windowWrite()]);
        assert.equal(view.save().disabled, false);
        assert.deepEqual(view.seen.toasts.map(([, colour]) => colour), ["green"]);
        assert.equal(view.seen.reloads, 1);
    });
});
