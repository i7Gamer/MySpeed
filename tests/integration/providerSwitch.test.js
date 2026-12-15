import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {bootServer, api, seedTests} from "./helpers/boot.js";
import {listSwitchStatistics, STATISTICS_PAGE_ROWS} from "../../server/controller/speedtests.js";
import {switchWindow} from "../../server/util/providerSwitch.js";
import {zoneFromName} from "../../server/util/timezone.js";
import {createStatisticsBudget} from "../../server/util/statisticsBudget.js";

let server;
const date = "2024-04-01";
const plan = switchWindow(date, zoneFromName("Europe/Zurich"), new Date("2024-06-01T12:00Z"));
const base = "switchDate=" + date + "&tz=Europe%2FZurich&target=7";
const get = (query = base) => api(server.baseUrl, "/speedtests/statistics?" + query);
const row = (created, targetId = 7) => ({targetId, created: new Date(created).toISOString()});

before(async () => {
    server = await bootServer();
});
after(async () => {
    await server?.close();
});

describe("GET statistics for an explicit switch date", () => {
    it("rejects ambiguous, invalid or unbounded scopes", async () => {
        for (const query of ["switchDate=2024-04-01", "switchDate=2024-04-01&target=7&tzOffset=0",
            "switchDate=2024-04-01&tz=UTC", "switchDate=2024-04-01&tz=UTC&target=0",
            "switchDate=2024-04-01&tz=%2B05%3A30&target=7",
            "switchDate=2024-04-01&tz=UTC&target=2.1", "switchDate=2024-02-30&tz=UTC&target=1",
            "switchDate=9999-01-01&tz=UTC&target=1", "switchDate=2024-04-01&tz=Not/A_Zone&target=1",
            ...["target=8", "tz=UTC", "switchDate=2024-04-02", "range=all", "targets=7,8",
                "points=100", "compare=1", "from=2024-01-01", "to=2024-05-01"].map(q => base + "&" + q)])
            assert.equal((await get(query)).status, 400, query);
    });

    it("returns an explicit empty comparison for an unmatched target, not the full timeline", async () => {
        await seedTests(server.tests, [row("2024-03-25", null), row("2024-03-25", 33)]);
        const {body, status} = await get();
        assert.equal(status, 200);
        assert.deepEqual(Object.keys(body), ["providerSwitch"]);
        const report = body.providerSwitch;
        assert.equal(report.before.total, 0);
        assert.equal(report.after.total, 0);
        assert.equal(report.metrics.download.values, null);
    });

    it("honours local boundaries and target at read time; never returns failure details or provider fields", async () => {
        const before = [row("2024-03-25T08:10Z"), row("2024-03-25T09:10Z"), row("2024-03-25T10:10Z")];
        const after = [row("2024-04-08T07:20Z"), row("2024-04-08T08:20Z"), row("2024-04-08T09:20Z")];
        await seedTests(server.tests, [
            ...before, ...after.map(r => ({...r, download: 120})),
            {...before[0], error: "diagnostic host.example 192.0.2.81"},
            {...after[0], ping: -1, upload: -1, download: -1}, row("2024-03-25", 8), row("2024-03-25", null),
            row(plan.range.from.getTime() - 1), row(plan.range.to.getTime() + 1), row(plan.day.from), row(plan.day.to)
        ]);
        const {body, status} = await get();
        assert.equal(status, 200);
        const r = body.providerSwitch;
        assert.equal(r.target, 7);
        assert.equal(r.date, date);
        assert.equal(r.zone, "Europe/Zurich");
        assert.deepEqual(r.before, {...plan.before, total: 4, failed: 1});
        assert.deepEqual(r.after, {...plan.after, total: 4, failed: 1});
        assert.deepEqual(r.metrics.download.values, {before: 100, after: 120, low: 20, high: 20});
        assert.doesNotMatch(JSON.stringify(r), /diagnostic|host\.example|192\.0|ookla|error|provider|serverId/i);
    });

    it("shares the chart budget and can abort without returning partial matches", async () => {
        await seedTests(server.tests, [row("2024-03-25"), row("2024-04-08")]);
        await assert.rejects(listSwitchStatistics(plan, 7, undefined, createStatisticsBudget({bytes: 128})),
            {code: "STATISTICS_RANGE_TOO_LARGE"});
        const admit = createStatisticsBudget({activeLimit: 1, waitLimit: 0});
        await admit(async () => {
            await assert.rejects(listSwitchStatistics(plan, 7, undefined, admit), {code: "STATISTICS_BUSY"});
        });
        await assert.rejects(listSwitchStatistics(plan, 7, AbortSignal.abort(), admit), {name: "AbortError"});
        assert.equal((await listSwitchStatistics(plan, 7, undefined, admit)).before.total, 1);
    });

    it("does not charge the excluded day or a different target to an exact read", async () => {
        await seedTests(server.tests, [row("2024-03-25", 22), row(plan.day.from), row(plan.day.to)]);
        const summary = await listSwitchStatistics(plan, 7, undefined, createStatisticsBudget({bytes: 128}));
        assert.equal(summary.before.total + summary.after.total, 0);
    });

    it("does not drop or duplicate equal timestamps at a page boundary", async () => {
        const n = STATISTICS_PAGE_ROWS + 2;
        await seedTests(server.tests, [...Array.from({length: n}, () => row("2024-03-25T08:10Z")),
            row("2024-04-08T07:00Z")]);
        const {status, body} = await get();
        assert.equal(status, 200);
        assert.deepEqual(body.providerSwitch.metrics.download.before, {matched: n, usable: n});
        assert.equal(body.providerSwitch.metrics.download.slots, 1);
        assert.equal(body.providerSwitch.metrics.download.values, null);
    });
});
