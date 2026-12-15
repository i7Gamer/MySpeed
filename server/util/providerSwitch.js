import {parseDateRange} from "./dateRange.js";
import {localDateTime, localWallClock} from "./timezone.js";

// Four weeks on each side, independent of the dashboard's period comparison.
// The handover day may include both connections. Today is not a full day.
// Step on the calendar (never by 24 elapsed hours across an offset change).
const DAYS = 28;
const HOURS = 24;
const SLOTS = 7 * HOURS;
const MIN_SLOTS = 3;
const METRICS = ["download", "upload", "ping"];

export const switchWindow = (date, zone, now = new Date()) => {
    // Intl also accepts numeric offsets in the timezone field. Those cannot
    // follow a shift in the middle of the comparison.
    if (!zone?.name || /^[+-]/.test(zone.name) || typeof date !== "string"
        || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)) return null;
    const day = parseDateRange(date, date, {zone});
    const today = localDateTime(zone, now).date;
    if (!day.valid || date > today || localDateTime(zone, day.from).date !== date) return null;

    const shift = (value, days) => {
        const result = new Date(value + "T00:00:00Z");
        result.setUTCDate(result.getUTCDate() + days);
        return result.toISOString().slice(0, 10);
    };
    const before = {from: shift(date, -DAYS), to: shift(date, -1)};
    const limit = shift(date, DAYS);
    const last = limit < today ? limit : shift(today, -1);
    const after = last > date ? {from: shift(date, 1), to: last} : null;
    const range = parseDateRange(before.from, after?.to ?? before.to, {zone});
    return range.valid ? {date, day, before, after, range, zone} : null;
};

const side = (period) => ({
    coverage: {from: period?.from ?? null, to: period?.to ?? null, total: 0, failed: 0},
    buckets: Object.fromEntries(METRICS.map(metric => [metric, {
        counts: new Uint32Array(SLOTS), means: new Float64Array(SLOTS), usable: 0
    }]))
});

// Summarise each metric on its own common set: a speed-only test is not
// evidence of zero latency. Every matched weekday/hour gets one vote even
// when the test cadence or the number of weeks on the two sides differs.
const compare = (left, right) => {
    const before = {usable: left.usable, matched: 0};
    const after = {usable: right.usable, matched: 0};
    let slots = 0;
    let first = 0;
    let second = 0;
    let low = Infinity;
    let high = -Infinity;
    for (let i = 0; i < SLOTS; i++) {
        if (!left.counts[i] || !right.counts[i]) continue;
        slots++;
        before.matched += left.counts[i];
        after.matched += right.counts[i];
        first += (left.means[i] - first) / slots;
        second += (right.means[i] - second) / slots;
        const change = right.means[i] - left.means[i];
        low = Math.min(low, change);
        high = Math.max(high, change);
    }
    // A descriptive range of observed changes, NOT a confidence interval.
    const values = slots < MIN_SLOTS ? null : {before: first, after: second, low, high};
    return {slots, before, after, values};
};

export const providerSwitchOver = (entries, plan, target) => {
    const before = side(plan.before);
    const after = side(plan.after);
    for (let i = 0; i < entries.length; i++) {
        const time = entries.instant[i];
        if (entries.targetAt(i) !== target || !Number.isFinite(time)
            || time < plan.range.from || time > plan.range.to
            || (time >= plan.day.from && time <= plan.day.to)) continue;

        const period = time < plan.day.from ? before : after;
        period.coverage.total++;
        if (entries.failed[i]) {
            period.coverage.failed++;
            continue;
        }
        const local = localWallClock(plan.zone, new Date(time));
        // Both occurrences of a repeated hour belong to the same local slot.
        const slot = local.getUTCDay() * HOURS + local.getUTCHours();
        for (const metric of METRICS) {
            const value = entries[metric][i];
            if (!Number.isFinite(value)) continue; // StatisticsColumns already cleaned the raw readings.
            const bucket = period.buckets[metric];
            bucket.usable++;
            bucket.counts[slot]++;
            bucket.means[slot] += (value - bucket.means[slot]) / bucket.counts[slot];
        }
    }
    const metrics = Object.fromEntries(METRICS.map(metric =>
        [metric, compare(before.buckets[metric], after.buckets[metric])]));
    return {target, date: plan.date, zone: plan.zone.name, before: before.coverage, after: after.coverage, metrics};
};
