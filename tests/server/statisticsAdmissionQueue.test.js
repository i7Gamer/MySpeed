import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {createStatisticsBudget} from "../../server/util/statisticsBudget.js";
import {StatisticsColumns} from "../../server/util/statistics.js";

const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return {promise, resolve};
};
const outcome = (promise) => promise.then(value => ({value}), error => ({error}));
const busy = {code: "STATISTICS_BUSY", status: 503};

describe("shared statistics admission", () => {
    it("admits a waiting read in FIFO order and refuses work above the queue cap", async () => {
        const gate = createStatisticsBudget({activeLimit: 1, waitLimit: 2});
        const held = deferred();
        const order = [];
        const first = gate(() => held.promise);
        const second = outcome(gate(() => order.push("second")));
        const third = outcome(gate(() => order.push("third")));
        await assert.rejects(gate(() => assert.fail("above the queue cap")), busy);
        assert.deepEqual(order, []);
        held.resolve();
        await first;
        assert.deepEqual(await second, {value: 1});
        assert.deepEqual(await third, {value: 2});
        assert.deepEqual(order, ["second", "third"]);
    });

    it("expires or cancels waiting work without running it and reuses its slot", async () => {
        const gate = createStatisticsBudget({activeLimit: 1, waitLimit: 1, waitMs: 25});
        const held = deferred();
        const first = gate(() => held.promise);
        await assert.rejects(gate(() => assert.fail("expired callback ran")), busy);
        const controller = new AbortController();
        const stale = outcome(gate(() => assert.fail("aborted callback ran"), controller.signal));
        controller.abort();
        assert.equal((await stale).error?.name, "AbortError");
        const waiting = outcome(gate(() => "admitted"));
        held.resolve();
        await first;
        assert.deepEqual(await waiting, {value: "admitted"});
    });

    it("charges grow-time typed copies as well as the final columns and returns the charge", async () => {
        const gate = createStatisticsBudget({bytes: 300});
        await assert.rejects(gate(reserve => {
            const columns = new StatisticsColumns(1, reserve);
            columns.append({});
            columns.append({});
        }), {code: "STATISTICS_RANGE_TOO_LARGE", status: 422});
        assert.equal(await gate(reserve => {
            const columns = new StatisticsColumns(2, reserve);
            columns.append({});
            columns.append({});
            return columns.length;
        }), 2);
    });
});
