import { after, before, beforeEach, it } from "node:test";
import assert from "node:assert/strict";
import schedule from "node-schedule";
import { api, bootServer, setConfig, waitFor } from "./helpers/boot.js";

const ORIGINAL = {quietHoursStart: "23:00", quietHoursEnd: "08:00", timezone: "Etc/UTC"};
const NEXT = {quietHoursStart: "22:00", quietHoursEnd: "07:00", timezone: "America/New_York"};
const CRON = "0 3 1 1 *";
let server, timer, configModel;

before(async () => {
    server = await bootServer();
    timer = await import("../../server/tasks/timer.js");
    configModel = (await import("../../server/models/Config.js")).default;
});

beforeEach(async () => {
    timer.stopTimer();
    for (const [key, value] of Object.entries({cron: CRON, ...ORIGINAL}))
        await setConfig(server.config, key, value);
    timer.startTimer(CRON, ORIGINAL.timezone);
});

after(async () => { await server?.close(); });

const patch = (key, values) => api(server.baseUrl, `/config/${key}`, {
    method: "PATCH",
    headers: {"content-type": "application/json"},
    body: JSON.stringify(values)
});
const save = values => patch("quietHours", values);
const status = async () => (await api(server.baseUrl, "/speedtests/status")).body;

const saved = async () => {
    const {body} = await api(server.baseUrl, "/config");
    return Object.fromEntries(Object.keys(ORIGINAL).map(key => [key, body[key]]));
};

it("positively advertises grouped writes and reads only this node's stored window", async () => {
    const job = timer.currentJob();
    const result = await api(server.baseUrl, "/config/quietHours");
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(result.body, {atomicQuietHours: true, ...ORIGINAL});
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.deepEqual(await saved(), ORIGINAL);
    assert.equal(timer.currentJob(), job);
});

it("does not disclose or change quiet hours on a preview instance", async () => {
    const job = timer.currentJob();
    process.env.PREVIEW_MODE = "true";
    try {
        const result = await api(server.baseUrl, "/config/quietHours");
        assert.equal(result.status, 403, result.text);
        for (const key of ["atomicQuietHours", ...Object.keys(ORIGINAL)])
            assert.equal(Object.hasOwn(result.body, key), false, key);

        const head = await api(server.baseUrl, "/config/quietHours", {method: "HEAD"});
        assert.equal(head.status, 403);
        assert.equal(head.text, "");
        assert.equal((await save(NEXT)).status, 403);
    } finally {
        delete process.env.PREVIEW_MODE;
    }
    assert.deepEqual(await saved(), ORIGINAL);
    assert.equal(timer.currentJob(), job);
});

it("requires operator access for grouped quiet-hours reads and writes even in view mode", async () => {
    const password = "QuietHoursFixture1!";
    try {
        await setConfig(server.config, "password", password);
        await setConfig(server.config, "passwordLevel", "read");

        const dashboard = await api(server.baseUrl, "/config");
        assert.equal(dashboard.status, 200, dashboard.text);
        assert.equal(dashboard.body.viewMode, true);
        assert.equal((await api(server.baseUrl, "/config/quietHours")).status, 401);
        assert.equal((await save(NEXT)).status, 401);

        const operator = await api(server.baseUrl, "/config/quietHours", {headers: {"x-password": password}});
        assert.equal(operator.status, 200, operator.text);
        assert.deepEqual(operator.body, {atomicQuietHours: true, ...ORIGINAL});
    } finally {
        await setConfig(server.config, "passwordLevel", "none");
        await setConfig(server.config, "password", "none");
    }
    assert.deepEqual(await saved(), ORIGINAL);
});

it("keeps all the old settings and the same job when the second edge write fails", async t => {
    const job = timer.currentJob();
    const due = job.nextInvocation().getTime();
    const update = configModel.update.bind(configModel);
    let attempted = false;
    t.mock.method(configModel, "update", async (values, options) => {
        if (options.where.key === "quietHoursEnd") {
            attempted = true;
            throw new Error("Simulated refused config write");
        }
        return update(values, options);
    });
    assert.equal((await save(NEXT)).status, 500);
    assert.equal(attempted, true, "test must reach the later write inside the transaction");
    assert.deepEqual(await saved(), ORIGINAL);
    assert.equal(timer.currentJob(), job);
    assert.equal(job.nextInvocation().getTime(), due);
});

it("changes both edges and adopts the new timezone on a successful save", async () => {
    const job = timer.currentJob();
    const due = job.nextInvocation().getTime();
    const result = await save(NEXT);
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(await saved(), NEXT);
    assert.equal(job.nextInvocation(), null);
    const replacement = timer.currentJob();
    assert.notEqual(replacement, job);
    assert.notEqual(replacement.nextInvocation().getTime(), due);
});

it("does not rearm existing jobs when only the window changes", async () => {
    const job = timer.currentJob();
    const edited = {...NEXT, timezone: ORIGINAL.timezone};
    assert.equal((await save(edited)).status, 200);
    assert.deepEqual(await saved(), edited);
    assert.equal(timer.currentJob(), job);
});

it("writes only the changed edges when the grouped request keeps the original timezone", async t => {
    const job = timer.currentJob();
    const due = job.nextInvocation().getTime();
    const update = configModel.update.bind(configModel);
    const written = [];
    t.mock.method(configModel, "update", (values, options) => {
        written.push(options.where.key);
        return update(values, options);
    });

    const edited = {...NEXT, timezone: ORIGINAL.timezone};
    assert.equal((await save(edited)).status, 200);
    assert.deepEqual(written.sort(), ["quietHoursEnd", "quietHoursStart"]);
    assert.deepEqual(await saved(), edited);
    assert.equal(timer.currentJob(), job);
    assert.equal(job.nextInvocation().getTime(), due);
});

it("rejects half-open settings before touching the database or scheduler", async () => {
    const job = timer.currentJob();
    assert.equal((await save({...NEXT, quietHoursEnd: "none"})).status, 400);
    assert.deepEqual(await saved(), ORIGINAL);
    assert.equal(timer.currentJob(), job);
});

it("reports the committed window separately if timer creation fails, and retries it", async t => {
    const job = timer.currentJob();
    const arm = schedule.Job.prototype.schedule;
    const refusal = t.mock.method(schedule.Job.prototype, "schedule", function (specification) {
        if (specification?.tz === NEXT.timezone) return false;
        return arm.call(this, specification);
    });
    try {
        const result = await save(NEXT);
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, {scheduleApplied: false});
        assert.deepEqual(await saved(), NEXT);
        assert.equal(timer.currentJob(), job, "refused replacement must leave the old job armed");
    } finally {
        refusal.mock.restore();
    }
    const retry = await save(NEXT);
    assert.deepEqual(retry.body, {scheduleApplied: true});
    assert.notEqual(timer.currentJob(), job);
});

it("reports the old live invocation rather than the just-saved but refused timezone", async t => {
    const job = timer.currentJob();
    const due = job.nextInvocation().toISOString();
    const arm = schedule.Job.prototype.schedule;
    t.mock.method(schedule.Job.prototype, "schedule", function (specification) {
        return specification?.tz === NEXT.timezone ? false : arm.call(this, specification);
    });
    const input = {...NEXT, quietHoursStart: "10:00", quietHoursEnd: "11:00"};
    assert.deepEqual((await save(input)).body, {scheduleApplied: false});
    assert.deepEqual(await saved(), input);
    assert.equal(timer.currentJob(), job);
    assert.equal((await status()).nextTest, due, "status must follow the armed job, not the refused rule");
});

it("filters the live schedule through the newly committed quiet window on its own clock", async t => {
    const hourly = "0 * * * *";
    await setConfig(server.config, "cron", hourly);
    timer.startTimer(hourly, ORIGINAL.timezone);
    const first = timer.currentJob().nextInvocation().getTime();
    const timezone = "Asia/Kolkata";
    const clock = instant => new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).format(instant);
    const arm = schedule.Job.prototype.schedule;
    t.mock.method(schedule.Job.prototype, "schedule", function (specification) {
        return specification?.tz === timezone ? false : arm.call(this, specification);
    });
    const result = await save({timezone, quietHoursStart: clock(first), quietHoursEnd: clock(first + 60_000)});
    assert.deepEqual(result.body, {scheduleApplied: false});
    assert.equal((await status()).nextTest, new Date(first + 3_600_000).toISOString(),
        "the live UTC tick is skipped according to the committed quiet window in India");
});

it("keeps the legacy schedule read and re-arm inside the admin mutation queue", async t => {
    const {mutateAdminEntities} = await import("../../server/util/adminMutation.js");
    const release = Promise.withResolvers();
    let pinned = false;
    const hold = async () => {
        if (pinned) return;
        pinned = true;
        await release.promise;
    };

    // Pin both query shapes: the old route's separate timezone read, or the
    // grouped transaction's schedule snapshot. Neither mock replaces any
    // database behavior. The queue sentinel is deterministic, not a race.
    const findByPk = configModel.findByPk.bind(configModel);
    t.mock.method(configModel, "findByPk", async (key, ...options) => {
        const row = await findByPk(key, ...options);
        if (key === "timezone") await hold();
        return row;
    });
    const findAll = configModel.findAll.bind(configModel);
    t.mock.method(configModel, "findAll", async options => {
        const rows = await findAll(options);
        if (options?.transaction && options.where?.key?.includes?.("cron")) await hold();
        return rows;
    });

    const replacement = "0 4 1 1 *";
    const response = patch("cron", {value: replacement});
    let queued, nextMutationEntered = false, dueAtNextMutation;
    try {
        await waitFor(() => pinned, {timeout: 2_000, message: "legacy schedule never reached its read"});
        queued = mutateAdminEntities(() => {
            nextMutationEntered = true;
            dueAtNextMutation = timer.currentJob()?.nextInvocation()?.toISOString();
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(nextMutationEntered, false, "another admin mutation entered during the legacy re-arm");
    } finally {
        release.resolve();
        await queued;
        await response;
    }
    assert.equal((await response).status, 200);
    assert.equal(dueAtNextMutation, timer.currentJob().nextInvocation().toISOString());
    assert.equal(new Date(timer.currentJob().nextInvocation().getTime()).getUTCHours(), 4);
});

// Shutdown is irreversible in the integration process; this must run last.
it("commits an admitted quiet-hours save but never re-arms after shutdown", async t => {
    const {markShutdown} = await import("../../server/util/speedtest.js");
    const transaction = server.db.transaction;
    t.mock.method(server.db, "transaction", async function (...args) {
        const result = await transaction.apply(this, args);
        markShutdown();
        timer.stopTimer();
        return result;
    });

    const reply = await save(NEXT);
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(await saved(), NEXT);
    assert.deepEqual(reply.body, {scheduleApplied: false});
    assert.equal(timer.currentJob(), undefined);
    assert.deepEqual(Object.keys(schedule.scheduledJobs), []);
    assert.equal((await status()).nextTest, null);

    const legacy = await patch("cron", {value: "0 4 1 1 *"});
    assert.equal(legacy.status, 500);
    assert.equal(legacy.body.committed, true);
    assert.equal(legacy.body.scheduleApplied, false);
    assert.equal(timer.currentJob(), undefined, "legacy PATCH must not re-arm during shutdown either");
    assert.deepEqual(Object.keys(schedule.scheduledJobs), []);
});
