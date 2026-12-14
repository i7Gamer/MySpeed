import {after, before, it} from "node:test";
import assert from "node:assert/strict";
import parser from "scheduler-parser";
import {api, bootServer, seedTarget, seedTests, setConfig} from "./helpers/boot.js";

let server, timer, pause, targets, previewSchedule;
const hourly = "0 * * * *";
const post = cron => api(server.baseUrl, "/config/schedulePreview", {
    method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({cron})
});

before(async () => {
    server = await bootServer();
    timer = await import("../../server/tasks/timer.js");
    pause = await import("../../server/controller/pause.js");
    targets = await import("../../server/controller/targets.js");
    ({previewSchedule} = await import("../../server/controller/schedulePreview.js"));
    await setConfig(server.config, "timezone", "Europe/Zurich");
});
after(async () => { await server?.close(); });

const rows = (item, bytes, overrides) => bytes.map((value, i) => ({
    targetId: item.id, provider: item.provider,
    created: new Date(Date.now() - 5000 - 1000 * i).toISOString(),
    bytesDownloaded: value, bytesUploaded: 10, ...overrides
}));

it("uses every enabled target, ignores manual, failed, old and future rows and does not alter the running schedule", async () => {
    const a = await seedTarget({name: "Not in the response"});
    const b = await targets.create({name: "Other", provider: "cloudflare"});
    const c = await targets.create({name: "Off", provider: "ookla", enabled: false});
    await seedTests(server.tests, [
        ...rows(a, [10, 20, 30]), ...rows(b, [50, 60, 70]), ...rows(c, [1000, 2000, 3000]),
        ...rows(a, [900], {type: "custom"}), ...rows(b, [900], {error: "Not in the response"}),
        ...rows(a, [900], {created: new Date(Date.now() - 31 * 86400000).toISOString()}),
        ...rows(b, [900], {created: new Date(Date.now() + 3600000).toISOString()})
    ]);
    const before = await server.config.readScheduleConfig();
    const job = timer.currentJob(), generation = timer.scheduleGeneration();
    const count = await server.tests.count();
    const {status, body, headers, text} = await post("0,30 * * * *");
    assert.equal(status, 200, text);
    assert.equal(headers.get("cache-control"), "no-store");
    assert.equal(body.state, "ready");
    assert.equal(body.zone, "Europe/Zurich");
    assert.equal(body.checkedCron, "0,30 * * * *");
    assert.equal(body.runs.length, 5);
    assert.equal(body.targets, 2);
    assert.equal(body.rounds, 1440);
    assert.equal(body.bytes, 1440 * (30 + 70));
    assert.doesNotMatch(text, /Not in the response|targetId|provider|error|serverHost/);
    assert.deepEqual(await server.config.readScheduleConfig(), before);
    assert.equal(timer.currentJob(), job);
    assert.equal(timer.scheduleGeneration(), generation);
    assert.equal(await server.tests.count(), count);
    assert.equal(timer.pendingDelayCount(), 0);
});

it("reads the pending healthy job, not a fresh fold, without advancing or replacing the live iterator", async ctx => {
    const cron = "30 2 * * *";
    const timezone = "Europe/Zurich";
    const armed = new Date("2026-10-25T00:59Z");
    const now = Date.parse("2026-10-25T01:20Z");
    ctx.mock.timers.enable({apis: ["Date"], now});
    // Stage only read-only handles. This never registers a callback, starts
    // a timer or writes a setting. The test's job and both digests are healthy.
    const stage = ({rule, tz}) => {
        const clock = parser.parseExpression(rule, {currentDate: armed, tz});
        const due = clock.next();
        return {nextInvocation: () => due, cancel() {}, clock};
    };
    await seedTarget();
    assert.equal(timer.startTimer(cron, timezone, stage), true);
    try {
        const before = await server.config.readScheduleConfig();
        const job = timer.currentJob();
        const generation = timer.scheduleGeneration();
        const pending = job.nextInvocation();
        const next = ctx.mock.method(job.clock, "next");
        assert.equal(pending.getTime(), Date.parse("2026-10-26T01:30Z"));
        assert.equal(timer.retainedStart(cron, "UTC"), undefined);
        assert.equal(timer.retainedStart(hourly, timezone), undefined);
        const kept = await previewSchedule(cron);
        assert.equal(kept.checkedCron, cron);
        assert.equal(kept.runs[0].at, pending.getTime());
        assert.equal(kept.rounds, 29);
        // A different spelling is a fresh schedule, even with these same instants.
        assert.equal((await previewSchedule("30 02 * * *")).runs[0].at, Date.parse("2026-10-25T01:30Z"));
        assert.equal(timer.currentJob(), job);
        assert.equal(timer.scheduleGeneration(), generation);
        assert.equal(job.nextInvocation(), pending);
        assert.equal(next.mock.callCount(), 0);
        assert.deepEqual(await server.config.readScheduleConfig(), before);
    } finally {
        timer.stopTimer();
    }
});

it("refuses an excess request without queuing or asserting cron validation", async ctx => {
    await seedTarget();
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    ctx.mock.method(server.tests, "findAll", () => hold);
    const pending = [previewSchedule(hourly), previewSchedule(hourly)];
    try {
        const {status, body} = await post(hourly);
        assert.equal(status, 503);
        assert.deepEqual(body, {state: "busy"});
    } finally {
        release([]);
        await Promise.all(pending);
    }
    assert.equal((await previewSchedule(hourly)).checkedCron, hourly);
});

it("distinguishes incomplete history, paused tests, no scheduled targets and invalid expressions", async () => {
    const item = await seedTarget();
    await seedTests(server.tests, [...rows(item, [10, 20, null]), ...rows(item, [10, 20], {bytesUploaded: null})]);
    const preview = (await post(hourly)).body;
    assert.equal(preview.state, "ready");
    assert.equal(preview.bytes, null);
    pause.updateState(true);
    try {
        assert.deepEqual((await post(hourly)).body, {state: "paused", checkedCron: hourly});
        assert.deepEqual((await post("0 0 31 4 1")).body, {state: "invalid"});
        assert.equal(pause.currentState, true);
    } finally {
        pause.updateState(false);
    }
    await seedTarget({enabled: false});
    assert.deepEqual((await post(hourly)).body, {state: "disabled", bytes: 0, rounds: 0, checkedCron: hourly});
    for (const cron of ["", "* * * * * *", "0 0 31 4 1", "*/0 * * * *", "*".repeat(256), null, 3, [hourly]])
        assert.deepEqual((await post(cron)).body, {state: "invalid"});
});

it("withholds the whole estimate if historical traffic cannot be tied to the current iperf3 mode", async () => {
    const a = await seedTarget();
    const b = await targets.create({name: "LAN", provider: "iperf3", endpoint: "fixture.invalid"});
    await seedTests(server.tests, [...rows(a, [5, 10, 15]), ...rows(b, [20, 30, 40])]);
    const {body} = await post(hourly);
    assert.equal(body.runs.length, 5);
    assert.equal(body.targets, 2);
    assert.equal(body.bytes, null);
    assert.equal(body.modeUnknown, true);
});

it("keeps the original schedule and quiet hours on a draft that never runs", async () => {
    await seedTarget();
    await setConfig(server.config, "quietHoursStart", "22:00");
    await setConfig(server.config, "quietHoursEnd", "07:00");
    const before = await server.config.readScheduleConfig();
    assert.deepEqual((await post("0 23 * * *")).body, {state: "quiet", checkedCron: "0 23 * * *"});
    assert.deepEqual(await server.config.readScheduleConfig(), before);
});

it("confirms the exact sparse draft even if fewer than five starts fit in the bounded forecast", async ctx => {
    const cron = "30 2 29 3 *";
    ctx.mock.timers.enable({apis: ["Date"], now: Date.parse("2026-03-27T00:00Z")});
    const item = await seedTarget();
    await seedTests(server.tests, rows(item, [10, 20, 30]));
    await setConfig(server.config, "quietHoursStart", "22:00");
    await setConfig(server.config, "quietHoursEnd", "03:00");
    const before = await server.config.readScheduleConfig();
    const generation = timer.scheduleGeneration();
    const {status, body} = await post(cron);
    assert.equal(status, 200);
    assert.equal(body.state, "partial");
    assert.equal(body.checkedCron, cron);
    assert.deepEqual(body.runs, [{at: Date.parse("2026-03-29T01:30Z"), offset: -120}]);
    assert.equal(body.rounds, 1);
    assert.equal(body.bytes, 30);
    assert.equal(timer.scheduleGeneration(), generation);
    assert.deepEqual(await server.config.readScheduleConfig(), before);
});

it("bounds simultaneous previews and releases admission after cancellation", async () => {
    const first = previewSchedule(hourly);
    const second = previewSchedule(hourly, () => true);
    assert.equal((await previewSchedule(hourly)).state, "busy");
    assert.equal((await first).state, "ready");
    assert.equal((await second).state, "unavailable");
    assert.equal((await previewSchedule(hourly)).state, "ready");
});

it("does not preview operator data on a demo or for read-only visitors", async () => {
    process.env.PREVIEW_MODE = "true";
    try {
        assert.equal((await post(hourly)).status, 403);
    } finally {
        delete process.env.PREVIEW_MODE;
    }
    try {
        await setConfig(server.config, "password", "SchedulePreviewFixture1!");
        await setConfig(server.config, "passwordLevel", "read");
        const result = await post(hourly);
        assert.equal(result.status, 401);
        assert.doesNotMatch(result.text, /Zurich|rounds|targets|bytes/);
    } finally {
        await setConfig(server.config, "password", "none");
        await setConfig(server.config, "passwordLevel", "none");
    }
});

it("limits previews before authentication without throttling other settings", async () => {
    // Cheap invalid drafts spend the same quota as full estimates.
    for (let request = 0; request < 60; request++)
        assert.equal((await post("")).status, 200);
    assert.equal((await api(server.baseUrl, "/config/quietHours")).status, 200);

    try {
        await setConfig(server.config, "password", "SchedulePreviewFixture1!");
        const {status, body, headers} = await post(hourly);
        assert.equal(status, 429);
        assert.match(body.message, /too many requests/i);
        const retry = Number(headers.get("retry-after"));
        assert.ok(retry > 0 && retry <= 60);

        server.resetRateLimits();
        assert.equal((await post(hourly)).status, 401);
    } finally {
        await setConfig(server.config, "password", "none");
    }
});
