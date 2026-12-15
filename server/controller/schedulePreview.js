import { Op } from "sequelize";
import { isValidCron } from "cron-validator";
import { CRON_OPTIONS, retainedStart, scheduleGeneration, scheduleChangedSince } from "../tasks/timer.js";
import { readScheduleConfig } from "./config.js";
import { roundTargets } from "./targets.js";
import { currentState as paused } from "./pause.js";
import tests from "../models/Speedtests.js";
import { LIST_ORDER } from "./speedtests.js";
import { SUCCESSFUL_TEST_FILTER } from "../util/testOutcome.js";
import { previewTimes, THIRTY_DAYS, estimateBytes } from "../util/schedulePreview.js";

// Read only the transfer counters and their identity. Keep the query bounded
// across the entire instance, not one query per target. An underrepresented
// target means "unavailable", not a partial total for the rest of the round.
const samples = now => tests.findAll({
    attributes: ["targetId", "provider", "bytesDownloaded", "bytesUploaded"],
    where: {
        ...SUCCESSFUL_TEST_FILTER, type: "auto",
        created: {[Op.between]: [new Date(+now - THIRTY_DAYS).toISOString(), now.toISOString()]}
    },
    limit: 512, order: LIST_ORDER, raw: true
});

const calculate = async (cron, cancelled) => {
    if (typeof cron !== "string" || cron.length > 255 || !isValidCron(cron, CRON_OPTIONS))
        return {state: "invalid"};
    const generation = scheduleGeneration();
    const stale = () => cancelled() || scheduleChangedSince(generation);
    const [config, targets] = await Promise.all([readScheduleConfig(), roundTargets()]);
    const now = new Date();
    if (stale()) return {state: "unavailable"};
    const preview = await previewTimes(cron, config, now, stale, retainedStart(cron, config.timezone));
    if (stale()) return {state: "unavailable"};
    // Only a successful scheduler check can enable a custom save, even
    // when there are no enabled targets or testing is currently paused.
    if (!["ready", "partial", "quiet"].includes(preview.state)) return preview;
    if (!targets.length) return {state: "disabled", rounds: 0, bytes: 0, checkedCron: cron};
    if (paused) return {state: "paused", checkedCron: cron};
    if (preview.state === "quiet") return {...preview, checkedCron: cron};

    // An iperf3 target can switch TCP/UDP, duration, stream count and
    // bitrate without changing its id. History has no such mode snapshot;
    // neither a nullable packet-loss value nor nominal rates can restore it.
    const modeUnknown = preview.rounds > 0 && targets.some(target => target.provider === "iperf3");
    if (modeUnknown) return {...preview, checkedCron: cron, targets: targets.length, bytes: null, modeUnknown};
    const rows = preview.rounds ? await samples(now) : [];
    if (stale()) return {state: "unavailable"};
    return {...preview, checkedCron: cron, targets: targets.length, bytes: estimateBytes(targets, rows, preview.rounds)};
};

// Do not queue drafts: a newer edit will replace an old one, and the
// scheduler itself must stay responsive while an operator previews a rule.
let active = 0;
const MAX_ACTIVE = 2;
export const previewSchedule = async (cron, cancelled = () => false) => {
    if (active >= MAX_ACTIVE) return {state: "busy"};
    active++;
    try {
        return await calculate(cron, cancelled);
    } finally {
        active--;
    }
};
