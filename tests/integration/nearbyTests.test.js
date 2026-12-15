import {after, before, beforeEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import {api, bootServer, seedTests, seedTarget, setConfig} from "./helpers/boot.js";

let server, create, MAX_RESULTS, nearbyTests;
let source, second;
const created = "2026-10-25T00:59:30.000Z";
const time = offset => new Date(Date.parse(created) + offset).toISOString();
const read = (id = 1, headers) => api(server.baseUrl, "/speedtests/" + id + "/nearby", {headers});
const seed = (rows, anchor = {}) => seedTests(server.tests, [
    {id: 1, targetId: source.id, created, error: "Network unreachable", ...anchor}, ...rows
]);

before(async () => {
    // Let the harness select its disposable SQLite store before importing models.
    server = await bootServer();
    ({create} = await import("../../server/controller/targets.js"));
    ({MAX_RESULTS, nearbyTests} = await import("../../server/controller/nearbyTests.js"));
});
after(async () => { await server?.close(); });
beforeEach(async () => {
    source = await seedTarget({name: "office.internal"});
    second = await create({name: "lab.internal", provider: "iperf3", endpoint: "private.example", enabled: false});
});

describe("GET /speedtests/:id/nearby", () => {
    it("answers only for an existing failure on a configured target; window and node cannot be overridden", async () => {
        await seed([{id: 2, targetId: second.id, created}]);
        for (const id of ["0", "-1", "1.5", "x", "9007199254740993"])
            assert.equal((await read(id)).status, 400);
        for (const query of ["target=1", "node=10", "minutes=1", "from="])
            assert.equal((await api(server.baseUrl, "/speedtests/1/nearby?" + query)).status, 400);
        for (const id of [2, 3]) assert.equal((await read(id)).status, 404);
        for (const targetId of [null, 987654]) {
            await seed([], {targetId});
            assert.equal((await read()).status, 404);
        }
        await seed([], {created: "not an instant"});
        assert.equal((await read()).status, 404);
    });

    it("reports the nearest test per configured target only, including manual-only and missing", async () => {
        const missing = await create({name: "other", provider: "cloudflare"});
        await seed([
            {id: 2, targetId: source.id, created: time(1)},
            {id: 3, targetId: 987654, created: time(2)},
            {id: 4, targetId: second.id, created: time(-30100), error: "timed out"},
            {id: 5, targetId: second.id, created: time(30100)},
            {id: 6, targetId: second.id, created: time(-30100), error: ""},
            {id: 7, targetId: missing.id, created: time(300001)}
        ], {error: "", ping: -1, download: -1, upload: -1});
        const {body, status, headers} = await read();
        assert.equal(status, 200);
        assert.equal(headers.get("cache-control"), "no-store");
        assert.deepEqual(body, {id: 1, targetId: source.id, created, windowMs: 300000, others: [
            {targetId: second.id, result: {offsetMs: -30100, failed: false}},
            {targetId: missing.id, result: null}
        ]});
    });

    it("retains a recorded interruption as a failed outcome, without copying any diagnostic or identity", async () => {
        const extra = {externalIp: "192.0.2.1", isp: "private ISP", serverHost: "host.internal",
            hops: "private", resultId: "private-key", provider: "iperf3"};
        await seed([{...extra, id: 2, targetId: second.id, created: time(300000),
            error: "The speedtest was stopped because MySpeed was shutting down"}], extra);
        const {body, status} = await read();
        assert.equal(status, 200);
        assert.deepEqual(body.others, [{targetId: second.id, result: {offsetMs: 300000, failed: true}}]);
        assert.doesNotMatch(JSON.stringify(body), /unreachable|shutting|192\.0|internal|private|iperf|error|isp/i);
    });

    it("does not return a possibly wrong neighbour on a partial read", async () => {
        await seed(Array.from({length: MAX_RESULTS}, (_, i) => ({id: 2 + i, targetId: second.id, created})));
        assert.equal((await read()).status, 422);
        await server.tests.destroy({where: {id: 2}});
        assert.equal((await read()).status, 200);
        await assert.rejects(nearbyTests(1, 1), {status: 422});
        await assert.rejects(nearbyTests(1, 50, AbortSignal.abort()), {name: "AbortError"});
        assert.equal((await read()).status, 200);
    });

    it("limits concurrent comparisons independently of statistics and releases both slots", async () => {
        await seed([]);
        const first = nearbyTests(1, 50);
        const concurrent = nearbyTests(1, 50);
        await assert.rejects(nearbyTests(1, 50), {status: 503});
        for (const result of await Promise.all([first, concurrent]))
            assert.deepEqual(result.others, [{targetId: second.id, result: null}]);
        assert.equal((await read()).status, 200);
    });

    it("limits comparisons across test IDs before authentication without metering ordinary detail reads", async () => {
        await setConfig(server.config, "password", "Nearby1!test");
        try {
            for (let id = 1; id <= 60; id++)
                assert.equal((await read(id)).status, 401);
            const denied = await read(61);
            assert.equal(denied.status, 429);
            assert.equal(denied.headers.get("cache-control"), "no-store");
            const retry = Number(denied.headers.get("retry-after"));
            assert.ok(retry > 0 && retry <= 60);
            assert.equal((await api(server.baseUrl, "/speedtests/1/nearby", {method: "HEAD"})).status, 429);
            assert.equal((await api(server.baseUrl, "/speedtests/1")).status, 401);
            server.resetRateLimits();
            assert.equal((await read()).status, 401);
        } finally {
            await setConfig(server.config, "password", "none");
        }
    });

    it("uses the history read gate, and even a viewer sees no extra details", async () => {
        await seed([{id: 2, targetId: second.id, created: time(1), error: "secret.internal 192.0.2.1"}]);
        const visitor = {"x-forwarded-for": "203.0.113.5"};
        await setConfig(server.config, "password", "Nearby1!test");
        try {
            await setConfig(server.config, "passwordLevel", "none");
            assert.equal((await read(1, visitor)).status, 401);
            await setConfig(server.config, "passwordLevel", "read");
            const answer = await read(1, visitor);
            assert.equal(answer.status, 200);
            assert.deepEqual(answer.body.others, [{targetId: second.id, result: {offsetMs: 1, failed: true}}]);
            assert.doesNotMatch(answer.text, /internal|192\.0|secret|example|unreachable/i);
        } finally {
            await setConfig(server.config, "password", "none");
            await setConfig(server.config, "passwordLevel", "none");
        }
    });
});
