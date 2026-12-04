import {afterEach, it} from "node:test";
import assert from "node:assert/strict";
import {act, cleanup, click, createElement as h, render, window} from "../helpers/renderHarness.js";
import i18next, {t} from "i18next";
import german from "../../client/public/assets/locales/de.json" with {type: "json"};
import {FrequencyDialog} from "@/common/components/FrequencyDialog/FrequencyDialog";
import {ConfigContext} from "@/common/contexts/Config";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {removeStored, writeStored} from "@/common/utils/Storage";

const CRON = "/api/config/cron";
const OFFSET = "/api/config/scheduleOffset";
const BOTH_WRITES = [[CRON, {value: "0,30 * * * *"}], [OFFSET, {value: "true"}]];
const originalFetch = globalThis.fetch;
const json = (body = {}, status = 200) => Response.json(body, {status});
const pending = () => json({committed: true, scheduleApplied: false, message: "Scheduler unavailable"}, 500);

afterEach(async () => {
    globalThis.fetch = originalFetch;
    cleanup();
    removeStored("currentNode");
    await i18next.changeLanguage("en");
});

const save = async (cron, offset = json(), beforeCronResponse = () => {}) => {
    const requests = [], toasts = [];
    let reloads = 0;
    globalThis.fetch = async (url, init) => {
        assert.equal(init.method, "PATCH");
        requests.push([url, JSON.parse(init.body)]);
        if (url.endsWith("/config/cron")) {
            beforeCronResponse();
            return cron;
        }
        assert.ok(url.endsWith("/config/scheduleOffset"));
        return offset;
    };
    const config = {cron: "0 * * * *", scheduleOffset: "false"};
    render(h(ConfigContext.Provider, {value: [config, () => reloads++]},
        h(PreferencesContext.Provider, {value: [{}]},
            h(ToastNotificationContext.Provider, {value: (text, colour) => toasts.push([text, colour])},
                h(FrequencyDialog, {open: true})))));
    const dialog = window.document.querySelector(".frequency-dialog");
    click([...dialog.querySelectorAll('[role="radio"]')]
        .find(option => option.querySelector("h3").textContent === t("options.cron.frequent")));
    click(dialog.querySelector('[role="switch"]'));
    await act(async () => click(dialog.querySelector(".dialog-buttons button")));
    return {requests, toasts, reloads};
};

it("keeps the offset, reloads and shows a localized orange warning when cron was saved but not scheduled", async () => {
    i18next.addResourceBundle("de", "translation", german);
    await i18next.changeLanguage("de");
    const result = await save(pending());
    assert.deepEqual(result.requests, BOTH_WRITES);
    assert.equal(typeof german.update.frequency_schedule_pending, "string");
    assert.deepEqual(result.toasts, [[german.update.frequency_schedule_pending, "orange"]]);
    assert.equal(result.reloads, 1);
});

it("does not send a partially saved local schedule's offset to a newly selected remote node", async () => {
    const result = await save(pending(), json(), () => writeStored("currentNode", 7));
    assert.deepEqual(result, {requests: BOTH_WRITES,
        toasts: [[t("update.frequency_schedule_pending"), "orange"]], reloads: 1});
});

it("does not send a partially saved remote schedule's offset to the local instance", async () => {
    writeStored("currentNode", 7);
    const requests = BOTH_WRITES.map(([url, body]) => [url.replace("/api", "/api/nodes/7"), body]);
    const result = await save(pending(), json(), () => removeStored("currentNode"));
    assert.deepEqual(result, {requests,
        toasts: [[t("update.frequency_schedule_pending"), "orange"]], reloads: 1});
});

it("keeps the usual green confirmation for a fully applied schedule", async () => {
    const result = await save(json({scheduleApplied: true}));
    assert.deepEqual(result, {requests: BOTH_WRITES, toasts: [[t("dropdown.changes_applied"), "green"]], reloads: 1});
});

for (const flags of [{}, {committed: false, scheduleApplied: false}, {committed: "true", scheduleApplied: false},
    {committed: true}, {committed: true, scheduleApplied: "false"}]) {
    it("does not send the offset after a refused cron write: " + JSON.stringify(flags), async () => {
        const result = await save(json({...flags, message: "Cron refused"}, 400));
        assert.deepEqual(result, {requests: [BOTH_WRITES[0]], toasts: [["Cron refused", "red"]], reloads: 1});
    });
}

for (const [name, cron] of [["is running", () => json()], ["is pending", pending]]) {
    it(`reports an offset refusal after a committed cron that ${name}`, async () => {
        const result = await save(cron(), json({message: "Offset refused"}, 400));
        assert.deepEqual(result, {requests: BOTH_WRITES, toasts: [["Offset refused", "red"]], reloads: 1});
    });
}

it("keeps the original status error when the cron refusal is not JSON", async () => {
    const result = await save(new Response("Bad Gateway", {status: 502}));
    assert.deepEqual(result, {requests: [BOTH_WRITES[0]],
        toasts: [["Request to cron failed with status 502", "red"]], reloads: 1});
});
