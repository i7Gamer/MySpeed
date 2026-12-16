import {beforeEach, it} from "node:test";
import assert from "node:assert/strict";
import schedule from "node-schedule";
import {api, bootServer, setConfig, waitFor} from "./helpers/boot.js";

const CRON = "0 4 1 7 *";
const REPLACEMENT = "0 5 1 7 *";
const LATE = "0 6 1 7 *";
const TIMEZONE = "Etc/UTC";

const json = {"content-type": "application/json", connection: "close"};

const restore = (server, cron) => api(server.baseUrl, "/storage/config", {
    method: "PUT", headers: json,
    body: JSON.stringify({config: {cron, timezone: TIMEZONE},
        targets: [], integrations: [], nodes: [], recommendations: []})
});

let server;

// Loading the server, running migrations and opening its socket are setup,
// not part of the restore/shutdown scenario's ten-second budget.
beforeEach(async (t) => {
    const booted = await bootServer();
    if (t.signal.aborted) {
        await booted.close();
        return;
    }
    server = booted;
}, {timeout: 60_000});

it("stops owned jobs and offsets, draining current and retired callbacks through an admitted restore",
    {timeout: 10000}, async (t) => {
        const timer = await import("../../server/tasks/timer.js");
        const releaseRestore = Promise.withResolvers();
        const releaseRetired = Promise.withResolvers();
        const releaseCurrent = Promise.withResolvers();
        let unrelated, restoring, closing;

        // Let the real scheduler account for a fired callback. Its only work
        // is a gated read of this test's disposable database.
        const fireGatedCallback = async (job, release) => {
            const read = Promise.withResolvers();
            let entered = false;
            job.job = async () => {
                if (entered) return;
                entered = true;
                await release.promise;
                try {
                    read.resolve({timezone: await server.config.getValue("timezone")});
                } catch (error) {
                    read.resolve({error: error.message});
                }
            };
            assert.ok(job.reschedule("* * * * * *"));
            await waitFor(() => entered, {timeout: 3000, message: "the owned callback did not fire"});
            assert.equal(job.running, 1);
            return read;
        };
        const armedJobs = () => Object.values(schedule.scheduledJobs)
            .filter(job => job !== unrelated && job.nextInvocation() !== null);

        try {
            unrelated = schedule.scheduleJob(new Date(Date.now() + 86400000), () => {});
            assert.ok(unrelated);
            const unrelatedDue = unrelated.nextInvocation().getTime();
            const assertUnrelatedArmed = () => {
                assert.equal(schedule.scheduledJobs[unrelated.name], unrelated,
                    "teardown must not cancel a job it does not own");
                assert.equal(unrelated.nextInvocation()?.getTime(), unrelatedDue);
            };

            await setConfig(server.config, "cron", CRON);
            await setConfig(server.config, "timezone", TIMEZONE);
            assert.equal((await restore(server, CRON)).status, 200);
            const retired = timer.currentJob();
            assert.ok(armedJobs().includes(retired));
            assert.equal(armedJobs().length, 3, "an identical restore arms the test and both digests");
            const retiredRead = await fireGatedCallback(retired, releaseRetired);

            // The first callback outlives its registry entry when a legacy
            // cron update installs the replacement schedule.
            const changed = await api(server.baseUrl, "/config/cron", {
                method: "PATCH", headers: json, body: JSON.stringify({value: REPLACEMENT})
            });
            assert.equal(changed.status, 200, changed.text);
            assert.equal(retired.nextInvocation(), null);
            assert.equal(schedule.scheduledJobs[retired.name], undefined);
            assert.equal(retired.running, 1);

            const current = timer.currentJob();
            const jobs = armedJobs();
            assert.ok(jobs.includes(current));
            assert.equal(jobs.length, 3);
            const currentRead = await fireGatedCallback(current, releaseCurrent);
            let offsetReleased = false;
            const offset = timer.delayRun(60000).then(() => { offsetReleased = true; });

            // Hold a real restore after commit and before its timer change.
            // Close must drain that admitted request without losing its reply.
            let restoreCommitted = false;
            const transaction = server.db.transaction;
            t.mock.method(server.db, "transaction", async function (...args) {
                const result = await transaction.apply(this, args);
                restoreCommitted = true;
                await releaseRestore.promise;
                return result;
            });
            let lateJob;
            const scheduleJob = schedule.Job.prototype.schedule;
            t.mock.method(schedule.Job.prototype, "schedule", function (spec) {
                const armed = scheduleJob.call(this, spec);
                if (armed && spec?.rule === LATE) lateJob = this;
                return armed;
            });
            let runningAtClose;
            const closeDb = server.db.close;
            t.mock.method(server.db, "close", function () {
                runningAtClose = [retired.running, current.running];
                return closeDb.call(this);
            });

            restoring = restore(server, LATE);
            await waitFor(() => restoreCommitted, {timeout: 2000, message: "the admitted restore did not commit"});
            closing = server.close();

            await waitFor(() => jobs.every(job => job.nextInvocation() === null),
                {timeout: 1500, message: "teardown left the original jobs armed while draining HTTP"});
            await offset;
            assert.equal(offsetReleased, true);
            assertUnrelatedArmed();

            // Let the current job settle while HTTP still prevents teardown.
            // Only the retired job can now keep the database open.
            releaseCurrent.resolve();
            assert.deepEqual(await currentRead.promise, {timezone: TIMEZONE});
            await waitFor(() => current.running === 0,
                {timeout: 1500, message: "the current callback did not finish"});

            releaseRestore.resolve();
            assert.equal((await restoring).status, 200);
            assert.ok(lateJob, "the admitted restore exercised the post-close rearm window");
            await waitFor(() => lateJob.nextInvocation() === null,
                {timeout: 1500, message: "the restore re-armed a job after the first cancellation"});
            assertUnrelatedArmed();
            assert.equal(runningAtClose, undefined, "the database closed while owned callbacks were held");

            releaseRetired.resolve();
            assert.deepEqual(await retiredRead.promise, {timezone: TIMEZONE});
            await closing;
            assert.deepEqual(runningAtClose, [0, 0]);
            assert.equal(timer.currentJob(), undefined);
            assert.equal(timer.pendingDelayCount(), 0);
            assert.deepEqual(Object.values(schedule.scheduledJobs), [unrelated]);
            assertUnrelatedArmed();
        } finally {
            // Leave even the failure path finite on the unpatched harness.
            releaseRestore.resolve();
            releaseCurrent.resolve();
            releaseRetired.resolve();
            unrelated?.cancel();
            await restoring?.catch(() => undefined);
            timer.stopTimer();
            if (closing) await closing;
            else await server.close();
        }
    });
