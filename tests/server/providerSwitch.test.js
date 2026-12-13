import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {columnsOf} from "../../server/util/statistics.js";
import {zoneFromName, serverZone} from "../../server/util/timezone.js";
import {switchWindow, providerSwitchOver} from "../../server/util/providerSwitch.js";

const now = new Date("2025-01-06T12:00:00Z");
const plan = (date = "2024-04-01", zone = "Europe/Zurich", clock = now) =>
    switchWindow(date, zoneFromName(zone), clock);
const at = (created, download = 20, overrides = {}) =>
    ({created, targetId: 7, upload: 10, download, ping: 16, error: null, ...overrides});
const compare = (rows, window = plan()) => providerSwitchOver(columnsOf(rows), window, 7);
const day = 86400000;

describe("Provider switch: the viewer's calendar, not the server's", () => {
    it("excludes the whole switch date and keeps the local endpoints across spring forward", () => {
        const window = plan();
        assert.deepEqual(window.before, {from: "2024-03-04", to: "2024-03-31"});
        assert.deepEqual(window.after, {from: "2024-04-02", to: "2024-04-29"});
        assert.equal(window.range.from.toISOString(), "2024-03-03T23:00:00.000Z");
        assert.equal(window.range.to.toISOString(), "2024-04-29T21:59:59.999Z");
        const rows = [window.range.from.getTime() - 1, window.range.from, window.day.from.getTime() - 1,
            window.day.from, window.day.to, window.day.to.getTime() + 1, window.range.to,
            window.range.to.getTime() + 1].map(t => at(new Date(t).toISOString()));
        const result = compare(rows, window);
        assert.equal(result.before.total, 2);
        assert.equal(result.after.total, 2);
        assert.equal(result.metrics.download.slots, 0);
    });

    it("counts neither the current day nor a future date, even across the date line", () => {
        const date = "2025-01-06";
        assert.deepEqual(plan(date, "Pacific/Kiritimati").before, {from: "2024-12-09", to: "2025-01-05"});
        assert.equal(plan(date, "Pacific/Kiritimati").after, null); // Jan 7 locally
        assert.equal(plan("2025-01-07", "Pacific/Pago_Pago"), null); // still Jan 6
        assert.deepEqual(plan("2025-01-04", "Pacific/Pago_Pago").after, {from: "2025-01-05", to: "2025-01-05"});
        assert.deepEqual(compare([at("2025-01-06T12:01:00Z")], plan(date, "UTC")).after,
            {from: null, to: null, total: 0, failed: 0});
    });

    it("handles leap days, rejects malformed and non-existent days, and requires an IANA zone", () => {
        assert.deepEqual(plan("2024-02-29").after, {from: "2024-03-01", to: "2024-03-28"});
        assert.equal(plan("2011-12-30", "Pacific/Apia"), null);
        for (const date of ["2023-02-29", "2024-04-31", "2024-4-01", ["2024-04-01"], "", null, "0"])
            assert.equal(plan(date), null);
        assert.equal(switchWindow("2024-04-01", serverZone, now), null);
    });

    it("matches the same weekday and local hour across spring forward, not a nearby test", () => {
        const result = compare([at("2024-03-25T08:09Z"), at("2024-04-08T07:58Z"),
            at("2024-04-08T08:09Z"), at("2024-04-09T07:58Z")]);
        assert.equal(result.metrics.download.slots, 1);
        assert.deepEqual(result.metrics.download.after, {matched: 1, usable: 3});
        assert.equal(result.metrics.download.values, null);
    });

    it("pools both instants of the autumn fold into one slot and counts both readings", () => {
        const result = compare([at("2024-10-27T00:30Z"), at("2024-10-27T01:30Z"),
            at("2024-11-03T01:30Z")], plan("2024-10-28"));
        assert.equal(result.metrics.download.slots, 1);
        assert.deepEqual(result.metrics.download.before, {matched: 2, usable: 2});
    });
});

describe("Provider switch: matched support and spread", () => {
    it("does not let mixed targets, an undated row or a mixed day change support", () => {
        const result = compare([at("2024-03-25T08:00Z", 5, {targetId: null}),
            at("2024-03-25T08:00Z", 5, {targetId: 8}), at("bad"), at("2024-04-01T08:00Z")]);
        assert.deepEqual(result, compare([]));
    });

    it("excludes failures and counts missing readings per metric without mistaking zero for absence", () => {
        const t = "2024-03-25T08:00Z";
        const result = compare([at(t, "0", {upload: null, ping: 0}), at(t, 12, {error: "provider.example"}),
            at(t, "-1", {upload: -1, ping: -1}), at(t, -1, {upload: "5", ping: 11}),
            at(t, "bad", {ping: NaN, upload: Infinity}), at("2024-04-08T07:01Z")]);
        assert.equal(result.before.total, 5);
        assert.equal(result.before.failed, 2);
        for (const metric of Object.values(result.metrics)) {
            assert.deepEqual(metric.before, {matched: 1, usable: 1});
            assert.equal(metric.values, null);
        }
        assert.ok(!JSON.stringify(result).includes("provider.example"));
    });

    it("weights slots equally despite uneven repeats and computes the observed signed range", () => {
        const rows = [at("2024-03-25T08:00Z", 0), at("2024-03-25T08:40Z", 20), at("2024-04-08T07:05Z", 22),
            at("2024-03-25T09:00Z", 80), at("2024-04-08T08:00Z", 74)];
        assert.equal(compare(rows).metrics.download.values, null);
        rows.push(at("2024-03-25T10:00Z", 30), at("2024-04-08T09:00Z", 30, {ping: 0}), at("2024-04-09T09:00Z", 900));
        const {download, ping} = compare(rows).metrics;
        assert.deepEqual(download, {slots: 3, before: {matched: 4, usable: 4}, after: {matched: 3, usable: 4},
            values: {before: 40, after: 42, low: -6, high: 12}});
        assert.equal(ping.slots, 2);
        assert.equal(ping.values, null);
    });

    it("agrees with direct grouped arithmetic for irregular samples across named zones", () => {
        const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
        let compared = 0;
        for (const zone of ["Australia/Lord_Howe", "Europe/Zurich", "America/New_York", "Asia/Kathmandu"]) {
            const clock = new Intl.DateTimeFormat("en-GB", {
                timeZone: zone, weekday: "short", hour: "2-digit", hourCycle: "h23"
            });
            for (const date of ["2024-03-20", "2024-10-18"]) {
                const window = plan(date, zone);
                for (let n = 0; n < 15; n++) {
                    const rows = [];
                    const sides = [new Map(), new Map()];
                    for (let i = 0; i < 96; i++) {
                        const side = i % 2;
                        const pair = Math.floor(i / 2);
                        if ((i + n) % 13 === 0) continue;
                        const time = Date.parse(date) + ((side ? 3 : -18) + (pair % 4)) * day
                            + (n * 7 + pair * 5) % 24 * 3600000 + (i % 4) * 900000;
                        const key = clock.format(time);
                        const value = (i * 31 + n * 17) % 137;
                        rows.push(at(new Date(time).toISOString(), value));
                        const bucket = sides[side];
                        if (!bucket.has(key)) bucket.set(key, []);
                        bucket.get(key).push(value);
                    }
                    const slots = [...sides[0].keys()].filter(key => sides[1].has(key));
                    const actual = compare(rows, window).metrics.download;
                    assert.equal(actual.slots, slots.length);
                    if (slots.length < 3) {
                        assert.equal(actual.values, null);
                        continue;
                    }
                    compared++;
                    const [a, b] = sides.map(arr => slots.map(key => mean(arr.get(key))));
                    const differences = b.map((value, index) => value - a[index]);
                    const expected = {before: mean(a), after: mean(b), low: Math.min(...differences), high: Math.max(...differences)};
                    for (const [key, value] of Object.entries(expected))
                        assert.ok(Math.abs(value - actual.values[key]) < 1e-9);
                }
            }
        }
        assert.ok(compared >= 45);
    });
});
