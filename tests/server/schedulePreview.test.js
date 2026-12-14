import {it} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {estimateBytes, previewTimes} from "../../server/util/schedulePreview.js";
import {isQuietHour} from "../../server/util/quietHours.js";
import {zoneFromName} from "../../server/util/timezone.js";

// Check the dependency in node-schedule's context. No Job or setTimeout is
// registered: time is injected and we only ask the production iterator.
const require = createRequire(import.meta.url);
const scheduler = createRequire(require.resolve("node-schedule"));
const parser = scheduler("cron-parser");
const BASE = new Date("2028-01-01T00:00:00.000Z");
const utc = {timezone: "UTC"};
const zurich = {timezone: "Europe/Zurich"};
const night = {...zurich, quietHoursStart: "22:00", quietHoursEnd: "06:00"};

it("keeps the dry run parser pinned to the scheduler version", () => {
    assert.equal(require("scheduler-parser/package.json").version, scheduler("cron-parser/package.json").version);
});

for (const [label, config, cron, current] of [
    ["host clock, no configured timezone", {timezone: "none"}, "0 12 * * *", "2026-01-31T09:21Z"],
    ["Zurich spring gap", zurich, "30 2 * * *", "2026-03-27T03:00Z"],
    ["Zurich autumn fold", zurich, "30 2 * * *", "2026-10-23T03:00Z"],
    ["month and year boundary", zurich, "0,30 * * * *", "2026-12-31T21:30Z"],
    ["Sunday 7", zurich, "0 0 * * 7", "2026-06-25T09:30Z"],
    ["day and month names", utc, "0 0 2 JAN MON", "2026-12-30T23:00Z"],
    ["local midnight at a quarter-hour offset", {timezone: "Asia/Kathmandu"}, "0 0 * * *", "2026-12-30T18:15Z"],
    ["month end, leap day", utc, "0 0 29 FEB *", "2027-02-28T23:00Z"],
    ["DST in a quiet interval", night, "*/15 * * * *", "2026-03-28T21:00Z"],
    ["autumn fold in a quiet interval", night, "*/15 * * * *", "2026-10-24T20:00Z"],
    ["inclusive quiet start, exclusive end", night, "0 * * * *", "2026-03-22T20:59Z"],
    ["short active window", {...night, quietHoursStart: "06:01"}, "0,30 * * * *", "2026-03-20T00:00Z"]
]) {
    it(`matches node-schedule and quiet-hours eligibility: ${label}`, async () => {
        const zone = zoneFromName(config.timezone);
        const currentDate = new Date(current);
        const rule = parser.parseExpression(cron, {currentDate, tz: zone.name ?? undefined});
        const expected = [];
        for (let i = 0; expected.length < 5 && i < 300; i++) {
            const date = rule.next().toDate();
            if (!isQuietHour(date, config.quietHoursStart, config.quietHoursEnd, zone))
                expected.push({at: +date, offset: zone.offsetAt(date)});
        }
        assert.equal(expected.length, 5);
        const actual = await previewTimes(cron, config, currentDate);
        assert.equal(actual.state, "ready");
        assert.equal(actual.asOf, +currentDate);
        assert.equal(actual.zone, zone.name ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
        assert.deepEqual(actual.runs, expected);
    });
}

it("keeps the single eligible minute across a fall fold without exhausting the preview", async () => {
    const result = await previewTimes("* * * * *", {...night, quietHoursStart: "06:01"},
        new Date("2026-10-24T22:00Z"));
    assert.equal(result.state, "ready");
    assert.deepEqual(result.runs.map(run => run.at),
        [25, 26, 27, 28, 29].map(day => Date.UTC(2026, 9, day, 5)));
});

it("counts ordinary starts without walking through every minute of the month", async () => {
    for (const [cron, rounds] of [
        ["* * * * *", 43200], ["0,30 * * * *", 1440], ["0 * * * *", 720],
        ["1,1 2,2 * * *", 30], ["0 0 29 FEB *", 0], ["0 0 31 * *", 1]
    ]) assert.equal((await previewTimes(cron, utc, BASE)).rounds, rounds, cron);

    assert.equal((await previewTimes("0 * * * *", night, BASE)).rounds, 30 * 16);
    // March 31 00:00 CEST is within 30 elapsed days from Feb 28 23:30 CET.
    assert.equal((await previewTimes("0 0 31 * *", zurich, new Date("2026-02-28T22:30Z"))).rounds, 1);
});

it("reports a consistently silent schedule separately from a malformed one or a cancelled preview", async () => {
    assert.equal((await previewTimes("0 1 * * *", night, BASE)).state, "quiet");
    assert.equal((await previewTimes("0 0 31 4 1", utc, BASE)).state, "invalid");
    assert.equal((await previewTimes("* * * * *", utc, BASE, () => true)).state, "unavailable");
    assert.equal((await previewTimes("0 0 * * *", {...night, quietHoursStart: "06:00"}, BASE)).state, "ready");
});

it("includes spring starts that escape an otherwise completely silent clock slot", async () => {
    const config = {...night, quietHoursEnd: "03:00"};
    const now = new Date("2026-03-27T00:15Z");
    const once = await previewTimes("30 2 * * *", config, now);
    assert.equal(once.state, "ready");
    assert.deepEqual(once.runs.map(run => run.at),
        [29, 28, 26, 25, 31].map((day, i) => Date.UTC(2026 + i, 2, day, 1, 30)));
    assert.equal(once.rounds, 1);

    const every = await previewTimes("* 2 * * *", config, now);
    assert.deepEqual(every.runs.map(run => run.at), [0, 1, 2, 3, 4].map(m => Date.UTC(2026, 2, 29, 1, m)));
    assert.equal(every.rounds, 60, "do not truncate a projection to just the five starts shown");
    assert.equal((await previewTimes("* 2,3 * * *", config, now)).rounds, 1800, "do not count 03:xx twice");
    assert.equal((await previewTimes("* 2 * * *", {...config, quietHoursEnd: "03:15"}, now)).rounds, 45);
    assert.equal((await previewTimes("* 2 * * *", config, new Date("2026-04-01T00:00Z"))).rounds, 0);
});

it("counts the scheduler's real starts across a half-hour jump, including late edits and retained rules", async () => {
    const timezone = "Australia/Lord_Howe";
    const zone = zoneFromName(timezone);
    const before = "2026-10-03T14:31Z";
    const late = "2026-10-03T15:10Z";
    for (const [cron, armed, at, silent, count, state] of [
        ["15,45 2 * * *", before, before, true, 0, "quiet"],
        ["0,30 2 * * 0", before, before, true, 0, "quiet"],
        ["30 2 * * *", before, before, false, 30, "ready"],
        ["0,15,30,45 2,3 * * *", before, before, false, 238, "ready"],
        // Arming in the last half hour before the gap gives a different
        // result from keeping a job already armed in the preceding half.
        ["15,45 2 * * *", late, late, true, 2, "partial"],
        ["15,45 2 * * *", before, late, true, 0, "quiet"]
    ]) {
        const config = silent ? {timezone, quietHoursStart: "22:00", quietHoursEnd: "03:00"} : {timezone};
        const now = new Date(at);
        const actual = parser.parseExpression(cron, {tz: timezone, currentDate: new Date(armed)});
        let first = actual.next().toDate();
        while (+first <= +now) first = actual.next().toDate();
        const expected = [];
        for (let due = first; due - now <= 30 * 86400000; due = actual.next().toDate()) {
            if (!isQuietHour(due, config.quietHoursStart, config.quietHoursEnd, zone))
                expected.push({at: +due, offset: zone.offsetAt(due)});
        }
        assert.equal(expected.length, count);
        const result = await previewTimes(cron, config, now, undefined, armed === at ? undefined : +first);
        assert.equal(result.state, state, cron);
        assert.equal(result.rounds ?? 0, count, cron);
        assert.deepEqual(result.runs ?? [], expected.slice(0, 5), cron);
    }
});

it("shows known exceptions instead of rejecting a valid rule with fewer starts in six years", async () => {
    const config = {...night, quietHoursEnd: "03:00"};
    const now = new Date("2026-03-27T00:00Z");
    for (const [day, year, count] of [[29, 2026, 1], [31, 2030, 0], [25, 2029, 0]]) {
        const result = await previewTimes(`30 2 ${day} 3 *`, config, now);
        assert.equal(result.state, "partial");
        assert.deepEqual(result.runs, [{at: Date.UTC(year, 2, day, 1, 30), offset: -120}]);
        assert.equal(result.rounds, count);
    }
});

it("follows a retained invocation through both DST edges without assuming the new rule starts now", async () => {
    const cron = "30 2 * * *";
    for (const [armed, at, first, fresh] of [
        ["2026-10-25T00:59Z", "2026-10-25T01:20Z", "2026-10-26T01:30Z", "2026-10-25T01:30Z"],
        ["2026-03-29T00:59Z", "2026-03-29T01:20Z", "2026-03-29T01:30Z", "2026-03-30T00:30Z"]
    ]) {
        const now = new Date(at);
        const running = parser.parseExpression(cron, {currentDate: new Date(armed), tz: zurich.timezone});
        const pending = running.next().getTime();
        const expected = [pending, ...Array.from({length: 4}, () => running.next().getTime())];
        assert.equal(pending, Date.parse(first));
        const retained = await previewTimes(cron, zurich, now, undefined, pending);
        assert.deepEqual(retained.runs.map(run => run.at), expected);
        assert.equal((await previewTimes(cron, zurich, now)).runs[0].at, Date.parse(fresh));
        assert.equal((await previewTimes(cron, zurich, now, undefined, pending + 1)).state, "unavailable");
    }
    const current = new Date("2026-03-29T01:20Z");
    const shifted = await previewTimes("* 2 * * *", {...night, quietHoursEnd: "03:00"}, current,
        undefined, Date.parse("2026-03-29T01:21Z"));
    assert.equal(shifted.rounds, 39);
    assert.equal(shifted.runs[0].at, Date.parse("2026-03-29T01:21Z"));
});

it("counts elapsed days over a transition without stepping through the entire month", async ctx => {
    const proto = Object.getPrototypeOf(require("scheduler-parser").parseExpression("* * * * *"));
    const next = ctx.mock.method(proto, "next");
    const now = new Date("2026-10-22T00:00Z");
    assert.equal((await previewTimes("* * * * *", zurich, now)).rounds, 43200);
    assert.ok(next.mock.callCount() < 150, "only calendar days and the changed hour require parser work");
    let checks = 0;
    const cancelled = await previewTimes("30 2 * * *", {...night, quietHoursEnd: "03:00"},
        new Date("2026-03-27T00:15Z"), () => ++checks > 15);
    assert.equal(cancelled.state, "unavailable");
});

it("applies the same deadline inside the exceptional clock search", async ctx => {
    let clock = 0;
    ctx.mock.method(performance, "now", () => clock);
    let calls = 0;
    const result = await previewTimes("30 2 * * *", {...night, quietHoursEnd: "03:00"}, BASE, () => {
        if (++calls === 8) clock = 2600;
        return false;
    });
    assert.equal(result.state, "unavailable");
    assert.ok(calls < 12);
});

const target = {id: 9, provider: "ookla"};
const another = {id: 12, provider: "cloudflare"};
const readings = (item, bytes) => bytes.map(v => ({
    targetId: item.id, provider: item.provider, bytesDownloaded: v, bytesUploaded: 10
}));

it("uses target medians, not an average across targets or a rate multiplied by nominal duration", () => {
    const rows = [...readings(target, [10, 20, 2500, 30]), ...readings(another, [40, "50", 60])];
    assert.equal(estimateBytes([target, another], rows, 40), (35 + 60) * 40);
    assert.equal(estimateBytes([target], rows, 15), 35 * 15);
    assert.equal(estimateBytes([target], readings(target, [...Array(20).fill(4), ...Array(24).fill(30)]), 2), 28);
});

it("does not mix providers, disabled targets, invalid or missing counters, or conceal a missing leg", () => {
    const rows = [...readings(target, [10, 20, 30]), ...readings(another, [10, 20, null, -1, undefined, "", 4.5]),
        ...readings({...another, provider: target.provider}, [20, 30, 40])];
    assert.equal(estimateBytes([target, another], rows, 3), null);
    assert.equal(estimateBytes([target], rows, 3), 90);
    assert.equal(estimateBytes([target], rows, null), null);
    assert.equal(estimateBytes([target], [...rows.slice(0, 2), {...rows[2], bytesUploaded: null}], 3), null);
    assert.equal(estimateBytes([target], readings(target, Array(3).fill(1e15)), 50), null);
});

it("distinguishes known zeroes from unavailable traffic", () => {
    assert.equal(estimateBytes([target], [], 8), null);
    assert.equal(estimateBytes([], [], 8), 0);
    assert.equal(estimateBytes([target], [], 0), 0);
    const rows = readings(target, [0, 0, 0]).map(r => ({...r, bytesUploaded: 0}));
    assert.equal(estimateBytes([target], rows, 8), 0);
});
