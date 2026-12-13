import {it} from "node:test";
import assert from "node:assert/strict";
import {buildStatistics} from "../../server/util/statistics.js";
import {resolveTimezone} from "../../server/util/timezone.js";

const range = {from: new Date("2026-01-01"), to: new Date("2027-01-01")};
const row = (created, download, error = null) => ({created, download, upload: 20, ping: 8, jitter: 1, time: 3, error});
const zone = resolveTimezone({tz: "Europe/Zurich"}).zone;
const week = rows => buildStatistics(rows, range, {zone, weekdayHours: true}).weekdayHours;

it("folds repeated local hours but keeps the instants distinct, and does not invent a spring reading", () => {
    const a = "2026-10-25T00:15:00Z";
    const b = "2026-10-25T01:15:00Z";
    const fall = week([row(a, 100), row(b, 40)]);
    assert.equal(fall.length, 168);
    assert.deepEqual(fall.filter(Boolean), [fall[2]]);
    assert.deepEqual(fall[2], {count: 2, download: 70, samples: [
        {at: Date.parse(b), download: 40}, {at: Date.parse(a), download: 100}
    ]});
    const spring = week([row("2026-03-29T00:30:00Z", 30), row("2026-03-29T01:30:00Z", 90)]);
    assert.equal(spring[1].download, 30);
    assert.equal(spring[2], null);
    assert.equal(spring[3].download, 90);
});

it("respects a fractional offset and day boundary, preserving zero but not failures, placeholders or missing dates", () => {
    const t = "2026-08-08T18:45:00Z";
    const {weekdayHours} = buildStatistics([
        row(t, 0), row(t, 10, "failure"), row(t, null), row(t, -1), row(t, NaN),
        row("invalid", 99), row(null, 99)
    ], range, {weekdayHours: true, offsetMinutes: -330});
    assert.deepEqual(weekdayHours.filter(Boolean), [weekdayHours[0]]);
    assert.deepEqual(weekdayHours[0], {count: 1, download: 0, samples: [{at: Date.parse(t), download: 0}]});
    assert.deepEqual(week([]), Array(168).fill(null));
});

it("uses all raw readings in the hourly pass but keeps at most three newest samples in each slot", () => {
    const base = Date.parse("2026-08-03T12:00:00Z");
    const rows = Array.from({length: 101}, (_, i) => row(base + i * 1000, i)).reverse();
    rows.push(rows.shift());
    const baseline = buildStatistics(rows, range, {maxPoints: 50, offsetMinutes: 0});
    assert.equal(baseline.downsampled, true);
    assert.ok(!Object.hasOwn(baseline, "weekdayHours"));
    let conversions = 0;
    const {weekdayHours, ...same} = buildStatistics(rows, range, {
        maxPoints: 50, zone: {offsetAt: () => { conversions++; return 0; }}, weekdayHours: true
    });
    assert.equal(conversions, rows.length);
    assert.deepEqual(same, baseline);
    assert.deepEqual(weekdayHours[24 + 12], {download: 50, count: 101, samples: [100, 99, 98]
        .map(i => ({at: base + i * 1000, download: i}))});
});
