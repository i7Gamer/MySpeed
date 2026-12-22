import {after, afterEach, before, beforeEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import {mkdir} from "node:fs/promises";
import path from "node:path";
import schedule from "node-schedule";
import {api, bootServer} from "./helpers/boot.js";

const CRON = "0 4 1 7 *";
const ZONE = "Etc/UTC";
const DESIRED = {cron: "0 6 1 7 *", timezone: "Asia/Tokyo"};
const ORIGINAL = {cron: CRON, timezone: ZONE};
const FALLBACK = "0 0 31 4 1";
let server, timer, settings;

const restore = config => api(server.baseUrl, "/storage/config", {
    method: "PUT", headers: {"content-type": "application/json"},
    body: JSON.stringify({config, targets: [], nodes: [], integrations: [], recommendations: []})
});
const isPairLookup = options => Array.isArray(options?.where?.key)
    && options.where.key.includes("cron") && options.where.key.includes("timezone");
const readPair = async () => Object.fromEntries((await settings.findAll({where: {key: ["cron", "timezone"]},
    raw: true})).map(row => [row.key, row.value]));
const jobs = () => Object.values(schedule.scheduledJobs);
const live = () => jobs().filter(job => job.nextInvocation());
const hour = (time, timeZone) => Number(new Intl.DateTimeFormat("en", {
    timeZone, hour: "2-digit", hourCycle: "h23"
}).format(time));
const assertClock = (cronHour, zone) => {
    const main = timer.currentJob();
    const digests = live().filter(job => job !== main);
    assert.equal(digests.length, 2);
    assert.equal(hour(main.nextInvocation().toDate(), zone), cronHour);
    assert.deepEqual(digests.map(job => hour(job.nextInvocation().toDate(), zone)), [8, 8]);
};

before(async () => {
    server = await bootServer();
    await mkdir(path.join(server.dataDir, "data", "logs"), {recursive: true});
    timer = await import("../../server/tasks/timer.js");
    settings = (await import("../../server/models/Config.js")).default;
});
beforeEach(async () => {
    for (const [key, value] of Object.entries(ORIGINAL)) await settings.update({value}, {where: {key}});
    timer.startTimer(CRON, ZONE);
});
afterEach(() => {
    timer.stopTimer();
    // Clean even the older scheduler's registry entries that have no
    // invocation; their existence is checked before teardown.
    for (const job of jobs()) job.cancel();
});
after(async () => { timer?.stopTimer(); await server?.close(); });

const heldSchedule = () => {
    timer.delayRun(60_000);
    const previous = live();
    const generation = timer.scheduleGeneration();
    return {previous, unchanged() {
        assert.deepEqual(live(), previous);
        assert.equal(timer.scheduleGeneration(), generation);
        assert.equal(timer.pendingDelayCount(), 1);
    }, replaced() {
        assert.equal(live().length, 3);
        assert.ok(previous.every(job => job.nextInvocation() === null));
        assert.equal(timer.scheduleGeneration(), generation + 1);
        assert.equal(timer.pendingDelayCount(), 0);
    }};
};

describe("configuration restore and the live schedule", () => {
    it("arms the committed cron and timezone without another database read after commit", async (t) => {
        const transaction = server.db.transaction;
        const findByPk = settings.findByPk;
        const findAll = settings.findAll;
        const preceding = heldSchedule();
        let committed = false;
        let awaitingResponse = true;
        let afterCommitReads = 0;
        let snapshots = 0;
        t.mock.method(server.db, "transaction", async function (...args) {
            const result = await transaction.apply(this, args);
            preceding.unchanged(); // No new scheduler work while the transaction was in flight.
            committed = true;
            return result;
        });
        t.mock.method(settings, "findByPk", async function (key, ...args) {
            if (committed && Object.hasOwn(DESIRED, key)) {
                afterCommitReads++;
                throw new Error("simulated schedule read refusal after commit");
            }
            return findByPk.call(this, key, ...args);
        });
        t.mock.method(settings, "findAll", async function (options) {
            if (awaitingResponse && isPairLookup(options)) {
                if (committed) {
                    afterCommitReads++;
                    throw new Error("simulated schedule pair read refusal after commit");
                }
                assert.ok(options.transaction, "the desired pair must be read in the restore transaction");
                snapshots++;
            }
            return findAll.call(this, options);
        });

        const response = await restore(DESIRED);
        awaitingResponse = false;
        assert.equal(response.status, 200);
        assert.equal(afterCommitReads, 0);
        assert.equal(snapshots, 1);
        assert.deepEqual(await readPair(), DESIRED);
        preceding.replaced();
        assertClock(6, DESIRED.timezone);
    });

    it("rolls back a failed in-transaction snapshot without touching the old schedule", async (t) => {
        const findAll = settings.findAll;
        const preceding = heldSchedule();
        let refusedSnapshot = false;
        t.mock.method(settings, "findAll", async function (options) {
            if (options?.transaction && isPairLookup(options)) {
                refusedSnapshot = true;
                throw new Error("simulated schedule snapshot read refusal");
            }
            return findAll.call(this, options);
        });

        const response = await restore(DESIRED);
        assert.equal(response.status, 500);
        assert.equal(refusedSnapshot, true);
        assert.equal(response.body.committed, undefined);
        assert.deepEqual(await readPair(), ORIGINAL);
        preceding.unchanged();
    });

    it("keeps the omitted setting during partial restores, including returning to the host clock", async () => {
        assert.equal((await restore({timezone: DESIRED.timezone})).status, 200);
        assert.deepEqual(await readPair(), {cron: CRON, timezone: DESIRED.timezone});
        assertClock(4, DESIRED.timezone);
        assert.equal((await restore({cron: DESIRED.cron})).status, 200);
        assert.deepEqual(await readPair(), DESIRED);
        assertClock(6, DESIRED.timezone);
        assert.equal((await restore({timezone: "none"})).status, 200);
        assert.deepEqual(await readPair(), {cron: DESIRED.cron, timezone: "none"});
        assertClock(6, undefined);
    });

    it("does not restart a healthy same-pair restore, an unrelated restore, or a validation refusal", async () => {
        const preceding = heldSchedule();
        assert.equal((await restore(ORIGINAL)).status, 200);
        preceding.unchanged();
        assert.equal((await restore({download: "123"})).status, 200);
        preceding.unchanged();
        const rejected = await restore({cron: "not a cron"});
        assert.equal(rejected.status, 500);
        assert.equal(rejected.body.key, "cron");
        preceding.unchanged();
        // Valid, but far past what the scheduler's parser can expand safely.
        const oversized = await restore({cron: "*,".repeat(10_000) + "* * * * *"});
        assert.equal(oversized.status, 500);
        assert.equal(oversized.body.key, "cron");
        preceding.unchanged();
        assert.deepEqual(await readPair(), ORIGINAL);
    });

    it("repairs a missing local speedtest and digests on an identical import", async () => {
        timer.stopTimer();
        assert.equal(live().length, 0);
        assert.equal((await restore(ORIGINAL)).status, 200);
        assertClock(4, ZONE);
    });

    it("repairs a canceled digest rather than accepting a healthy test job alone", async () => {
        live().find(job => job !== timer.currentJob()).cancel();
        assert.equal(live().length, 2);
        assert.equal((await restore(ORIGINAL)).status, 200);
        assertClock(4, ZONE);
    });

    for (const fault of ["a digest refuses", "a digest throws after registration", "the main and default refuse"]) {
        it(`keeps the previous jobs and repairs an identical retry when ${fault}`, async (t) => {
            const prior = heldSchedule();
            const realSchedule = schedule.Job.prototype.schedule;
            let refuse = true;
            t.mock.method(schedule.Job.prototype, "schedule", function (spec) {
                if (refuse && spec?.tz === DESIRED.timezone) {
                    if (fault === "the main and default refuse") {
                        if ([DESIRED.cron, server.config.configDefaults.cron].includes(spec.rule)) return false;
                    } else if (spec.rule === timer.DIGEST_MONTHLY_CRON) {
                        if (fault === "a digest refuses") return false;
                        realSchedule.call(this, spec);
                        throw new Error("simulated scheduling fault after job registration");
                    }
                }
                return realSchedule.call(this, spec);
            });

            const partial = await restore(DESIRED);
            assert.equal(partial.status, 500);
            assert.equal(partial.body.committed, true);
            assert.equal(partial.body.scheduleApplied, false);
            assert.match(partial.body.message, /imported.*schedule.*not/i);
            assert.deepEqual(await readPair(), DESIRED);
            prior.unchanged();
            assert.equal(jobs().length, 3, "the failed staging must leave no registered handle");

            refuse = false;
            assert.equal((await restore(DESIRED)).status, 200);
            prior.replaced();
            assertClock(6, DESIRED.timezone);
        });
    }

    it("uses the existing hourly fallback for an unarmable requested cron without churn on repeat", async () => {
        const config = {...ORIGINAL, cron: FALLBACK};
        assert.equal((await restore(config)).status, 200);
        assert.deepEqual(await readPair(), config);
        assert.equal(timer.nextRun(), timer.currentJob().nextInvocation().toISOString());
        // The request never had an invocation. The bundle must not leak
        // a dead library registry entry for that candidate.
        assert.equal(jobs().length, 3);
        const preceding = heldSchedule();
        assert.equal((await restore(config)).status, 200);
        preceding.unchanged();
    });

    // markShutdown is intentionally irreversible in this process; run last.
    it("does not re-arm anything if shutdown stopped the jobs during the restore", async (t) => {
        const transaction = server.db.transaction;
        const {markShutdown} = await import("../../server/util/speedtest.js");
        t.mock.method(server.db, "transaction", async function (...args) {
            const result = await transaction.apply(this, args);
            timer.stopTimer();
            markShutdown();
            return result;
        });

        const response = await restore(DESIRED);
        assert.equal(response.status, 500);
        assert.equal(response.body.committed, true);
        assert.equal(response.body.scheduleApplied, false);
        assert.equal(jobs().length, 0);
        assert.deepEqual(await readPair(), DESIRED);
    });
});
