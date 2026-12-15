import { setImmediate as yieldToLoop } from "node:timers/promises";
import parser from "scheduler-parser";
import { isQuietHour, minutesIntoDay, parseTimeOfDay } from "./quietHours.js";
import { zoneFromName } from "./timezone.js";
import { usableFigure } from "./metricValue.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const THIRTY_DAYS = 30 * DAY;
const RUNS = 5;
const QUIET_YEARS = 6;
const CONTEXT = 120; // minutes of scheduler history near a clock change
const MAX_MS = 2500;
const YIELD_MS = 8;
const MAX_STEPS = RUNS * 1500;
const UTC = {offsetAt: () => 0};

// One cooperative budget for the forecast, including any retained-clock
// reconciliation, the usage projection and the rare transition-only search.
const budgetFor = cancelled => {
    let slice = performance.now();
    const deadline = slice + MAX_MS;
    let steps = 0;
    return async () => {
        if (performance.now() - slice > YIELD_MS) {
            await yieldToLoop();
            slice = performance.now();
        }
        if (cancelled() || ++steps > MAX_STEPS || performance.now() >= deadline)
            throw new RangeError("Schedule preview exhausted");
    };
};

const regularSlots = (fields, start, end) => {
    const slots = [];
    for (const hour of new Set(fields.hour)) {
        for (const minute of new Set(fields.minute)) {
            const at = (hour * 60 + minute) * MINUTE;
            if (!isQuietHour(new Date(at), start, end, UTC)) slots.push(at);
        }
    }
    return slots;
};

// Each constant-offset span [from, until) has a simple calendar count.
// Select dates with the scheduler's DOM/DOW rules, adding whole days in
// one step. Inspect individual slots only for the two partial days.
const regularCount = async (cron, zone, slots, from, until, check) => {
    if (from >= until || !slots.length) return 0;
    const offset = zone.offsetAt(new Date(from)) * MINUTE;
    const lo = from - offset;
    const hi = until - offset;
    const midnight = Math.floor(lo / DAY) * DAY;
    const dateRule = cron.trim().split(/\s+/).slice(2).join(" ");
    const days = parser.parseExpression("0 0 " + dateRule, {
        utc: true, currentDate: new Date(midnight - 1000)
    });
    let count = 0;
    for (let day = days.next().getTime(); day < hi; day = days.next().getTime()) {
        await check();
        if (day >= lo && day + DAY <= hi) count += slots.length;
        else for (const slot of slots)
            if (day + slot >= lo && day + slot < hi) count++;
    }
    return count;
};

// As in timezone.js, no two clock changes fall within one day. Locate a
// change to minute precision (this application only accepts five fields).
const changeAt = (zone, from, until, before) => {
    let lo = Math.floor(from / MINUTE);
    let hi = Math.floor(until / MINUTE);
    while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (zone.offsetAt(new Date(mid * MINUTE)) === before) lo = mid;
        else hi = mid;
    }
    return hi * MINUTE;
};

// Ordinary wall times do not always describe the scheduler. In Zurich a
// restricted 02:xx can run at 03:xx in March, escaping quiet hours entirely,
// or be skipped in the second 02:xx in October. Ask the production parser
// across each change, not 43,200 times for a minutely rule. If no ordinary
// slot is eligible, only these exceptions can supply the next five starts.
const project = async ({cron, zone, slots, now, first, anchor, parse, quiet, check}) => {
    const until = +now + THIRTY_DAYS + 1; // include the last exact tick
    const horizon = slots.length ? until : new Date(now).setUTCFullYear(now.getUTCFullYear() + QUIET_YEARS);
    const exceptions = [];
    let cursor = +first;
    let count = 0;
    let before = zone.offsetAt(new Date(anchor));
    for (let left = anchor; left < horizon && (left < until || exceptions.length < RUNS); left += DAY) {
        await check();
        const right = Math.min(left + DAY, horizon);
        const after = zone.offsetAt(new Date(right));
        if (after === before) continue;
        const change = changeAt(zone, left, right, before);
        // For a half-hour jump (Lord Howe) or a change away from an
        // hour boundary (Chatham), advancing from :59 and from :00 can
        // give different starts. Preserve how the scheduler approached
        // the jump, including a draft armed just before it. Continue to
        // the next whole wall hour after any carried shift has elapsed.
        const shift = Math.abs(before - after);
        const partialHour = shift % 60 !== 0 || (change / MINUTE - before) % 60 !== 0;
        const probeFrom = partialHour ? Math.max(anchor, change - CONTEXT * MINUTE) : change - 1;
        const wallEnd = change / MINUTE - after + Math.max(60, shift);
        const end = (Math.ceil(wallEnd / 60) * 60 + after) * MINUTE;
        before = after;
        if (end <= cursor) continue;
        count += await regularCount(cron, zone, slots, cursor, Math.min(change, until), check);
        const probe = parse(new Date(probeFrom));
        for (;;) {
            await check();
            const due = probe.next().toDate();
            if (+due >= end || +due >= horizon) break;
            if (+due < change || +due < cursor || quiet(due)) continue;
            if (+due < until) count++;
            if (!slots.length && exceptions.length < RUNS)
                exceptions.push({at: +due, offset: zone.offsetAt(due)});
        }
        cursor = end;
    }
    count += await regularCount(cron, zone, slots, cursor, until, check);
    return {rounds: count, exceptions};
};

/**
 * Read the proposed rule with node-schedule's exact pinned parser, not the
 * separate v5 dependency used by the old countdown. Never register a Job.
 * "none" passes no tz, just as startTimer does: the server, not the browser.
 * Include each offset so repeated hours and differing browser tzdata do not
 * change the wall time. Only nominal ticks are knowable before a random delay.
 */
export const previewTimes = async (cron, config, now, cancelled = () => false, pending) => {
    const check = budgetFor(cancelled);
    const zone = zoneFromName(config.timezone);
    const {quietHoursStart: start, quietHoursEnd: end} = config;
    const quiet = date => isQuietHour(date, start, end, zone);
    const parse = currentDate => parser.parseExpression(cron, {tz: zone.name ?? undefined, currentDate});
    let schedule;
    let due;
    try {
        schedule = parse(now);
        due = schedule.next().toDate();
    } catch {
        return {state: "invalid"};
    }

    try {
        await check();
        // Saving an unchanged rule retains a healthy job. Its iterator can
        // remember crossing a gap/fold; a new iterator started inside that
        // hour does not. Rebuild nearby context on a private iterator and
        // require exact agreement with the job's next physical invocation.
        let anchor = +now;
        if (pending !== undefined && +due !== pending) {
            anchor -= CONTEXT * MINUTE;
            schedule = parse(new Date(anchor));
            do {
                await check();
                due = schedule.next().toDate();
            } while (+due <= +now);
            if (+due !== pending) return {state: "unavailable"};
        }

        const slots = regularSlots(schedule.fields, start, end);
        const {rounds, exceptions} = await project({cron, zone, slots, now, first: due, anchor, parse, quiet, check});
        await check();
        if (!slots.length && !exceptions.length) return {state: "quiet"};

        const runs = exceptions;
        const resume = parseTimeOfDay(end);
        while (slots.length && runs.length < RUNS) {
            await check();
            const offset = zone.offsetAt(due);
            if (!quiet(due)) runs.push({at: +due, offset});
            else {
                // Skip the silent interval but preserve the iterator through
                // a clock change and any carried skip/repeat state.
                const gap = (resume - minutesIntoDay(due, zone) + 1440) % 1440;
                let advance = gap - 1;
                const guard = schedule.fields.hour.length === 24 ? 0 : CONTEXT;
                const previous = zone.offsetAt(new Date(+due - guard * MINUTE));
                if (previous === offset) {
                    while (advance > 1 && zone.offsetAt(new Date(+due + (advance + guard) * MINUTE)) !== offset)
                        advance = Math.floor(advance / 2);
                    if (advance > 1) schedule = parse(new Date(+due + advance * MINUTE));
                }
            }
            if (runs.length < RUNS) due = schedule.next().toDate();
        }
        await check();
        // A valid rule can fire only on rare clock changes. A completed
        // bounded look-ahead with fewer starts isn't a validation failure.
        const observed = runs.filter(run => run.at <= +now + THIRTY_DAYS).length;
        return {
            state: runs.length === RUNS ? "ready" : "partial",
            zone: zone.name ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
            asOf: +now, runs, rounds: observed < RUNS ? observed : Math.max(observed, rounds)
        };
    } catch {
        // Cancellation, work cap or a projection failure is not evidence
        // that the entered expression was either accepted or rejected.
        return {state: "unavailable"};
    }
};

// Each enabled target is one leg of every automatic round, irrespective of
// the chart's current filter. Require at least three complete, recent samples
// per target and provider. No blending old providers or treating missing
// traffic as zero. Provider byte counters include LAN tests, not just WAN.
export const estimateBytes = (targets, rows, rounds) => {
    if (!Number.isSafeInteger(rounds) || rounds < 0) return null;
    if (rounds === 0 || targets.length === 0) return 0;
    const samples = new Map(targets.map(({id, provider}) => [id, {provider, bytes: []}]));
    for (const row of rows) {
        const data = samples.get(row.targetId);
        if (!data || data.provider !== row.provider || data.bytes.length >= 20) continue;
        const down = usableFigure(row.bytesDownloaded);
        const up = usableFigure(row.bytesUploaded);
        if (Number.isSafeInteger(down) && Number.isSafeInteger(up) && Number.isSafeInteger(down + up))
            data.bytes.push(down + up);
    }
    let perRound = 0;
    for (const {bytes} of samples.values()) {
        if (bytes.length < 3) return null;
        bytes.sort((a, b) => a - b);
        perRound += (bytes[Math.floor(bytes.length / 2)] + bytes[Math.floor((bytes.length - 1) / 2)]) / 2;
    }
    const total = Math.round(perRound * rounds);
    return Number.isSafeInteger(total) ? total : null;
};
