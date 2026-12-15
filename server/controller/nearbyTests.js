import {cast, col, fn, Op} from "sequelize";
import tests from "../models/Speedtests.js";
import targets from "../models/Targets.js";
import {isFailedTest, REQUIRED_MEASUREMENTS, usableFigure} from "../util/testOutcome.js";
import {createStatisticsBudget, StatisticsCapacityError} from "../util/statisticsBudget.js";

// A single, explicit read, independent of the overview's pages and the reader's
// target chip. No per-target queries, no all-history scan, no automatic retries.
export const WINDOW_MS = 5 * 60 * 1000;
export const MAX_RESULTS = 1000;
const admit = createStatisticsBudget({activeLimit: 2, waitLimit: 0});

const positiveId = value => Number.isSafeInteger(value) && value > 0;
const instant = stamp => {
    if (typeof stamp !== "string" || stamp.length !== 24) return null;
    const time = Date.parse(stamp);
    return Number.isFinite(time) && new Date(time).toISOString() === stamp ? time : null;
};

// Do not fetch or return a diagnostic. LENGTH counts bytes on MySQL. SQLite
// needs BLOB for this too, otherwise the first NUL terminates the string.
const errorBytes = fn("length", tests.sequelize.getDialect() === "sqlite"
    ? cast(col("error"), "BLOB") : col("error"));
const columns = ["id", "targetId", "created", ...REQUIRED_MEASUREMENTS, [errorBytes, "errorBytes"]];
const failed = row => isFailedTest({...row, error: Number(row.errorBytes) > 0});

export const nearestResults = (anchor, ids, rows) => {
    const time = instant(anchor.created);
    if (time === null || !positiveId(anchor.id) || !ids.includes(anchor.targetId)) return null;

    const matches = new Map(ids.filter(id => id !== anchor.targetId).map(id => [id, null]));
    for (const row of rows) {
        if (!matches.has(row.targetId) || !positiveId(row.id)) continue;
        const at = instant(row.created);
        if (at === null || Math.abs(at - time) > WINDOW_MS) continue;

        const isFailure = failed(row);
        // Never call a damaged legacy row a completed test just because it
        // didn't record an error. A measured zero, on the other hand, counts.
        if (!isFailure && REQUIRED_MEASUREMENTS.some(key => usableFigure(row[key]) === null)) continue;

        // Prefer the earlier instant on an equal distance, then the latest
        // record at that instant (as in the history list), never by outcome.
        const prior = matches.get(row.targetId);
        const offsetMs = at - time;
        if (!prior || Math.abs(offsetMs) < Math.abs(prior.offsetMs)
            || (offsetMs === -prior.offsetMs && offsetMs < 0)
            || (offsetMs === prior.offsetMs && row.id > prior.id))
            matches.set(row.targetId, {id: row.id, offsetMs, failed: isFailure});
    }

    return {
        id: anchor.id, targetId: anchor.targetId, created: anchor.created, windowMs: WINDOW_MS,
        others: [...matches].map(([targetId, match]) => ({
            targetId, result: match && {offsetMs: match.offsetMs, failed: match.failed}
        }))
    };
};

// IDs are local to this node. Find the centre from the stored failure, not
// from user-supplied times, and read only within the indexed UTC interval.
// Include the failure in that read so a deleted/replaced centre cannot pass.
export const nearbyTests = (id, maxTargets, signal) => admit(async () => {
    const anchor = await tests.findByPk(id, {attributes: columns, raw: true});
    signal?.throwIfAborted();
    const time = instant(anchor?.created);
    if (time === null || !positiveId(anchor.targetId) || !failed(anchor)) return null;

    const configured = await targets.findAll({
        attributes: ["id"], order: [["id", "ASC"]], limit: maxTargets + 1, raw: true
    });
    signal?.throwIfAborted();
    if (configured.length > maxTargets) throw new StatisticsCapacityError(false);
    const ids = configured.map(target => target.id);
    if (!ids.includes(anchor.targetId) || !ids.every(positiveId)) return null;

    const from = new Date(time - WINDOW_MS).toISOString();
    const to = new Date(time + WINDOW_MS).toISOString();
    if (from.length !== 24 || to.length !== 24) return null;
    const rows = await tests.findAll({
        attributes: columns, raw: true, limit: MAX_RESULTS + 1,
        where: {created: {[Op.between]: [from, to]}, targetId: {[Op.in]: ids}}
    });
    signal?.throwIfAborted();
    // A partial read might report the wrong neighbour or a false absence.
    if (rows.length > MAX_RESULTS) throw new StatisticsCapacityError(false);
    if (!rows.some(row => row.id === id && row.targetId === anchor.targetId
        && row.created === anchor.created && failed(row))) return null;
    return nearestResults(anchor, ids, rows);
}, signal);
