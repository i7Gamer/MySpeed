import {measuredLatency, readableFigure} from "@/common/utils/TestUtil";

const count = (value, ceiling) => Number.isSafeInteger(value) && value >= 0 && value <= ceiling;

const timestamp = (value) => {
    if (typeof value !== "string") return null;
    const date = new Date(value);
    return Number.isFinite(+date) && date.toISOString() === value ? date.getTime() : null;
};

// A day can also skip or repeat its final hour. Midnight on the next
// calendar date minus a millisecond gets both cases right.
const endOfDay = (date) => new Date(date).setHours(24, 0, 0, 0) - 1;

const positive = (value) => readableFigure(value) || null;

/**
 * Accept only server aggregates for the same selection. While the toolbar
 * moves, Statistics can still be displaying an older answer. All time and
 * bounded requests can even have identical day labels, hence askedCompare.
 * Use local day boundaries independently, including on a DST change.
 */
export const reportFor = (stats, {dateRange, targets, targetFilter, confirmedTarget, gradeLimits, targetsCurrent}) => {
    const {total, failed} = stats.tests ?? {};
    const dated = stats.rawDataPoints;
    const from = timestamp(stats.dateRange?.from);
    const to = timestamp(stats.dateRange?.to);
    if (targetsCurrent === false || stats.askedCompare !== Boolean(dateRange)
        || from === null || to === null || from > to
        || (dateRange && (from !== new Date(dateRange.from).setHours(0, 0, 0, 0)
            || to !== endOfDay(dateRange.to)))
        || !count(total, Number.MAX_SAFE_INTEGER) || !count(failed, total) || !count(dated, total))
        return {error: "selection"};
    if (!total) return {error: "empty"};
    if (!dated) return {error: "selection"};

    // One confirmed chip, or the only target on an instance without chips.
    // A lone current target does NOT imply that old or imported rows belong
    // to it. Names are operator-supplied and may contain private addresses.
    const target = confirmedTarget ?? (targets.length === 1 ? targets[0].id : null);
    if (confirmedTarget !== targetFilter || !Number.isSafeInteger(target) || target <= 0
        || !targets.some(({id}) => id === target))
        return {error: "target"};
    if (!Array.isArray(stats.targetIds) || !stats.targetIds.length) return {error: "selection"};
    if (stats.targetIds.length !== 1 || stats.targetIds[0] !== target)
        return {error: targets.length === 1 ? "history" : "selection"};

    // Only the server snapshot can attest to the limits used for targetMet.
    // The live client values can veto a stale report, never supply its numbers.
    // No new fetch: if settings changed while a summary was in flight, the
    // next ordinary Statistics refresh will bring fresh counts and limits.
    const limits = stats.targetLimits;
    const metrics = ["download", "upload", "ping"];
    if (limits != null && metrics.some(key =>
        (limits[key] !== null && !(Number.isFinite(limits[key]) && limits[key] > 0))
        || (gradeLimits && limits[key] !== positive(gradeLimits[key]))))
        return {error: "selection"};
    const {met, measured} = stats.targetMet ?? {};
    const graded = count(measured, total - failed) && count(met, measured)
        && (measured === 0 || metrics.some(key => limits?.[key] != null));
    const gap = stats.reliability?.largestGap?.seconds;

    // A closed list of numbers/booleans/nulls, not a copy with a few keys
    // removed. Never take medians of plotted buckets, or attach previous,
    // latest, labels, raw errors, node, target objects or request metadata.
    return {
        from, to, allTime: !dateRange, target, total, failed, dated,
        gap: dated > 1 && count(gap, Math.ceil((to - from) / 1000)) ? gap : null,
        download: readableFigure(stats.download?.median),
        upload: readableFigure(stats.upload?.median),
        ping: measuredLatency(stats.ping?.median),
        downloadTarget: limits?.download ?? null,
        uploadTarget: limits?.upload ?? null,
        pingTarget: limits?.ping ?? null,
        met: graded ? met : null,
        measured: graded ? measured : null
    };
};
