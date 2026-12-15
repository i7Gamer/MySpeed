// Manual profile. Each scenario gets a fresh process and a disposable SQLite
// store. Run unchanged on both trees, e.g.:
// node scripts/generate-migrations.js && node scripts/generate-integrations.js
// node --max-old-space-size=220 --expose-gc scripts/benchmark-statistics-reads.js four 65536
// Scenarios: single, four (overlapping controllers), http4 (parallel clients),
// mixed (occasional failures), targets (mixed, batched), failures (full outage).
// No service, speed test CLI, external provider, real history or wall-clock
// assertions. Peak RSS includes boot and seed; it isn't the budget charge.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {api, bootServer} from "../tests/integration/helpers/boot.js";

const [scenario = "single", count = "100000"] = process.argv.slice(2);
const rows = Number(count);
const four = scenario === "four" || scenario === "http4";
const mixed = scenario === "mixed" || scenario === "targets";
const limit = 350000;
assert.ok(["single", "four", "http4", "mixed", "targets", "failures"].includes(scenario));
assert.ok(Number.isSafeInteger(rows) && rows > 0 && rows <= limit);
const workers = four ? 4 : 1;
const server = await bootServer();
try {
    // 2-minute samples spanning DST, interleaved targets, repeated values
    // and ties. Seed in SQLite rather than retaining another copy in JS.
    await server.db.query(`WITH RECURSIVE ticks(n) AS (
        SELECT 0 UNION ALL SELECT n + 1 FROM ticks WHERE n + 1 < ${rows}
    ) INSERT INTO speedtests
        (created, targetId, ping, jitter, download, upload, time, provider, error,
         packetLoss, downloadLatency, uploadLatency, bytesDownloaded, bytesUploaded)
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 1735689600 + 120 * (n - (n % 29 = 1)), 'unixepoch'),
        1 + n % 3, 3.1 + (n * 313 % 999) / 10.0,
        CASE WHEN n % 13 != 1 THEN (n * 173 % 347) / 10.0 END,
        40 + (n * 104729 % 100000) / 100.0, 2 + (n * 509 % 10000) / 100.0,
        10 + n * 13 % 29, 'ookla', CASE
            WHEN ${scenario === "failures" ? 1 : 0} THEN 'No response from test provider after waiting for thirty seconds.'
            WHEN ${mixed ? 1 : 0} AND n % 47 = 1 THEN 'timeout' END,
        0, 26, 32, 11234567, 891011 FROM ticks`);
    assert.equal(await server.tests.count(), rows);
    const warm = await api(server.baseUrl, "/speedtests/statistics?from=2025-01-01&to=2025-01-02&tz=Europe/Zurich");
    assert.equal(warm.status, 200);
    const {listStatistics} = await import("../server/controller/speedtests.js");
    const {createStatisticsBudget} = await import("../server/util/statisticsBudget.js");
    const {zoneFromName} = await import("../server/util/timezone.js");
    // SQLite's synchronous driver may serialize independent HTTP arrivals.
    // The four-controller case admits all four on the same tick, sharing one
    // real budget. Report actual overlap, rather than just client concurrency.
    let active = 0, peak = 0;
    const budget = createStatisticsBudget();
    const admit = (work, signal) => budget(async reserve => {
        peak = Math.max(peak, ++active);
        try {
            return await work(reserve);
        } finally {
            active--;
        }
    }, signal);
    const zone = zoneFromName("Europe/Zurich");
    const query = "/speedtests/statistics?range=all&tz=Europe/Zurich&points=1000"
        + (scenario === "targets" ? "&targets=1,2,3" : "");
    const run = async () => {
        if (scenario !== "four") {
            const {status, text} = await api(server.baseUrl, query);
            return {status, text};
        }
        try {
            const result = await listStatistics(null, {zone, maxPoints: 1000}, admit);
            return {status: 200, text: JSON.stringify(result)};
        } catch (error) {
            if (![503, 422].includes(error.status)) throw error;
            return {status: error.status, text: error.code};
        }
    };

    globalThis.gc?.();
    const start = process.memoryUsage();
    const prePeak = process.resourceUsage().maxRSS;
    const cpu = process.cpuUsage();
    const began = performance.now();
    const responses = await Promise.all(Array.from({length: workers}, run));
    const elapsedMs = Math.round(performance.now() - began);
    const {system, user} = process.cpuUsage(cpu);
    const postPeak = process.resourceUsage().maxRSS;
    const digests = responses.map(({text}) => createHash("sha256").update(text).digest("hex"));
    const status = responses.map(response => response.status);
    const ok = responses.filter(response => response.status === 200);
    for (const {text} of ok) {
        const answer = JSON.parse(text);
        const groups = scenario === "targets" ? Object.values(answer.byTarget) : [answer];
        assert.equal(groups.length, scenario === "targets" ? 3 : 1);
        assert.equal(groups.reduce((total, item) => total + item.tests.total, 0), rows);
        const failed = groups.reduce((total, item) => total + item.tests.failed, 0);
        assert.equal(failed, scenario === "failures" ? rows : mixed ? Math.ceil((rows - 1) / 47) : 0);
    }
    if (scenario === "four") assert.equal(peak, workers);
    assert.ok(status.every(code => [200, 422, 503].includes(code)));
    console.log(JSON.stringify({scenario, runtime: process.version, rows, workers, status,
        overlap: peak || undefined, elapsedMs, cpuMs: Math.round((user + system) / 1000),
        startRssKiB: Math.round(start.rss / 1024), prePeakKiB: prePeak, peakRssKiB: postPeak,
        digests: digests.sort()}));
} finally {
    await server.close();
}
