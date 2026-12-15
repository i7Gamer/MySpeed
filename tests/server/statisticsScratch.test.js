import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {mapFixed, mapRounded} from "../../server/util/helpers.js";
import {columnsOf, statisticsOver} from "../../server/util/statistics.js";
import {buildStatistics as reference} from "../helpers/statisticsReference.js";

describe("reusable statistics scratch", () => {
    it("sorts only the measured prefix, never a stale value from a longer population", () => {
        const scratch = new Float64Array(5);
        const cases = [[99, 3, 6, 23, 12], ["2", NaN, "7", -1, null], [null, "bad"], [0], [4, 1, 10]];
        for (const sample of cases) {
            const rows = sample.map(download => ({download}));
            assert.deepEqual(mapFixed(rows, "download", undefined, scratch), mapFixed(rows, "download"));
        }
        assert.deepEqual([...scratch], [1, 4, 10, 23, 99]);
    });

    it("refuses to return a plausible but truncated median", () => {
        const rows = [{time: null}, {time: 2}, {time: 3}];
        assert.throws(() => mapRounded(rows, "time", undefined, new Float64Array(1)), RangeError);
        assert.deepEqual(mapRounded(rows, "time", undefined, new Float64Array(2)), mapRounded(rows, "time"));
    });

    it("retains the sign of a rounded median over tied signed zeros", () => {
        const scratch = new Float64Array(4);
        for (const times of [[0, -0, 1], [-0, 0, 1], [0, -0, -0, 1]]) {
            const rows = times.map(time => ({time}));
            assert.deepEqual(mapRounded(rows, "time", undefined, scratch), mapRounded(rows, "time"));
        }
    });

    it("preserves sum order, unrounded ping deviations and column order on repeat reads", () => {
        const from = new Date("2025-10-26T00:30:00.000Z");
        const to = new Date("2025-10-26T04:30:00.000Z");
        const rows = [1.014, 1.009, 1.1, null, 99].map((ping, i) => ({
            created: new Date(+from + [2, 3, 0, 1, 4][i] * 3600000).toISOString(),
            ping, jitter: [null, 0, "12.5", -1, 500][i],
            download: [2 ** 53, 1, 1, null, 500][i], upload: i, time: [0, -0, 2, null, 10][i],
            error: i === 4 ? "timeout" : null
        }));
        const columns = columnsOf(rows);
        const expected = reference(rows, {from, to}, {offsetMinutes: 0});
        assert.equal(expected.consistency.ping.deviation, 0.01);
        const original = Object.fromEntries(Object.entries(columns).map(([key, column]) => [key, column.slice()]));
        for (let i = 0; i < 2; i++) {
            const actual = statisticsOver(columns, {from, to}, {offsetMinutes: 0});
            assert.deepEqual(actual, expected);
            assert.equal(JSON.stringify(actual), JSON.stringify(expected));
            assert.deepEqual({...columns}, original);
        }
    });
});
