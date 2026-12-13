import {afterEach, beforeEach, it, mock} from "node:test";
import assert from "node:assert/strict";
import {
    act, cleanup, click, createElement as h, focus, focused, keydown, render
} from "../helpers/renderHarness.js";
import {Chart} from "chart.js";
import {useState} from "react";
import i18n from "i18next";
import german from "../../client/public/assets/locales/de.json" with {type: "json"};
import {PreferencesContext} from "@/common/contexts/Preferences";
import {ThemeContext} from "@/common/contexts/Theme";
import HourlyChart from "@/pages/Statistics/charts/HourlyChart.jsx";

const noop = () => {};
const originalError = console.error;
i18n.addResourceBundle("de", "translation", german);
beforeEach(() => {
    // No canvas context in jsdom. Keep the real chart and all its controls.
    mock.method(Chart.prototype, "update", noop);
    console.error = (...args) => {
        if (args[0] !== "Failed to create chart: can't acquire context from the given item") originalError(...args);
    };
});
afterEach(async () => {
    cleanup();
    mock.restoreAll();
    console.error = originalError;
    await i18n.changeLanguage("en");
});

const mount = (week, preferences = {}) => {
    const expand = mock.fn();
    const Card = () => {
        const [slot, setSlot] = useState(null);
        return h(HourlyChart, {
            hourlyAverages: [], weekdayHours: week, weekdayCell: slot, onWeekdayCell: setSlot, onClick: expand
        });
    };
    const {container} = render(h(PreferencesContext.Provider, {value: [preferences, noop]},
        h(ThemeContext.Provider, {value: {resolved: "dark", palette: "slate"}}, h(Card))));
    return {expand, find: s => container.querySelector(s), all: s => [...container.querySelectorAll(s)]};
};

it("keeps older nodes and incomplete grids on the original expandable bar chart", () => {
    for (const payload of [undefined, {}, [], Array(167).fill(null)]) {
        const {find, expand} = mount(payload);
        assert.ok(find(".chart-body canvas"));
        assert.equal(find(".week-toggle"), null);
        keydown(find(".chart-body"), "Enter");
        assert.equal(expand.mock.callCount(), 1);
    }
});

it("swaps in place; inspecting a cell never opens the modal or creates another chart", () => {
    const week = Array(168).fill(null);
    week[5] = {count: 1, download: 0, samples: [{at: 0, download: 0}]};
    week[6] = {count: 3, download: 80, samples: [{at: 1, download: 88}]};
    const {all, find, expand} = mount(week, {speedUnit: "mbytes", timeFormat: "12h"});
    const toggle = find(".week-toggle");
    assert.equal(toggle.getAttribute("aria-pressed"), "false");
    click(toggle);
    assert.equal(toggle.getAttribute("aria-pressed"), "true");
    assert.equal(all(".hourly-chart").length, 1);
    assert.equal(find("canvas"), null);
    assert.match(find(".week-bands button").textContent, /12 AM–5 AM/i);
    assert.match(find('th[scope="col"]').textContent, /12 AM/i);
    assert.ok(find("td[aria-selected=true] .week-thin"));
    assert.match(find(".week-reading").textContent, /5:00.*AM.*0 MB\/s.*1–2 tests/i);
    assert.match(find(".week-test").textContent, /GMT.*0 MB\/s/);
    click(all(".week-bands button")[1]);
    click(find("td .week-filled"));
    assert.match(find(".week-reading").textContent, /6:00.*AM.*10 MB\/s.*Tests: 3/i);
    assert.match(find(".week-test").textContent, /11 MB\/s/);
    click(find("td .week-empty"));
    assert.match(find(".week-reading").textContent, /No readings/);
    assert.equal(find("details"), null);
    assert.equal(expand.mock.callCount(), 0);
    click(find(".week-expand"));
    assert.equal(expand.mock.callCount(), 1);
    click(toggle);
    assert.ok(find("canvas"));
    assert.equal(find("[role=grid]"), null);
});

it("uses one grid tab stop, crosses bands with arrows, and respects the locale's first day", async () => {
    const week = Array(168).fill(null);
    week[5] = {count: 2, download: 50, samples: []};
    const {find, all} = mount(week);
    click(find(".week-toggle"));
    const cursor = () => find('td button[tabindex="0"]');
    focus(cursor());
    assert.equal(all('td button[tabindex="0"]').length, 1);
    keydown(cursor(), "ArrowRight");
    assert.equal(focused(), cursor());
    assert.match(focused().getAttribute("aria-label"), /Sun.*06:00.*No readings/);
    keydown(cursor(), "ArrowDown");
    assert.match(focused().getAttribute("aria-label"), /Mon.*06:00/);
    keydown(cursor(), "End");
    assert.match(focused().getAttribute("aria-label"), /Mon.*23:00/);
    keydown(cursor(), "Home");
    assert.match(focused().getAttribute("aria-label"), /Mon.*00:00/);
    await act(() => i18n.changeLanguage("de"));
    assert.equal(find('th[scope="row"]').textContent, i18n.t("calendar.mon"));
    assert.match(find(".week-reading").textContent, /Keine Messwerte/);
});

it("offers no invented scale for sparse rows and ignores invalid node readings", () => {
    const week = Array(168).fill(null);
    week[0] = {count: 10, download: -1};
    week[1] = {count: 0, download: 30};
    week[2] = {count: 2, download: 44, samples: [{download: 44, at: null}, {download: null, at: 1}]};
    const {find, all} = mount(week);
    click(find(".week-toggle"));
    assert.equal(find(".week-ramp"), null);
    assert.equal(find("details"), null);
    assert.equal(all("td .week-thin").length, 1);
    assert.equal(all("td .week-filled").length, 0);
    assert.ok(find("td[aria-selected=true] .week-thin"));
});
