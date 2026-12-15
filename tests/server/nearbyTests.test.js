import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {nearestResults, WINDOW_MS} from "../../server/controller/nearbyTests.js";

const anchor = {id: 1, targetId: 7, created: "2026-10-25T00:59:30.000Z"};
const sample = (offset, override = {}) => ({
    id: 2, targetId: 8, created: new Date(Date.parse(anchor.created) + offset).toISOString(),
    ping: 0, download: 0, upload: 0, errorBytes: null, ...override
});
const compare = (...rows) => nearestResults(anchor, [7, 8], rows).others[0].result;

describe("nearby test eligibility", () => {
    it("skips the anchor target, unassigned and retired targets; shows missing targets explicitly", () => {
        const records = [7, null, 100, 8].map((targetId, i) => sample(i * 10, {targetId}));
        assert.deepEqual(nearestResults(anchor, [7, 8, 9], records).others, [
            {targetId: 8, result: {offsetMs: 30, failed: false}}, {targetId: 9, result: null}
        ]);
        assert.equal(nearestResults(anchor, [8, 9], records), null);
    });

    it("keeps both edges, not a millisecond beyond, and preserves exact zero", () => {
        assert.equal(WINDOW_MS, 300_000);
        for (const edge of [-WINDOW_MS, 0, WINDOW_MS])
            assert.deepEqual(compare(sample(edge)), {offsetMs: edge, failed: false});
        assert.equal(compare(sample(300001), sample(-300001)), null);
    });

    it("uses UTC elapsed time, not the host's repeated or skipped wall clock hour", () => {
        for (const [created, next] of [
            ["2026-10-25T00:59:30.000Z", "2026-10-25T01:00:00.100Z"],
            ["2026-03-29T00:59:30.000Z", "2026-03-29T01:00:00.100Z"],
            ["2026-12-31T23:59:30.000Z", "2027-01-01T00:00:00.100Z"]
        ]) assert.equal(nearestResults({...anchor, created}, [7, 8],
            [sample(0, {created: next})]).others[0].result.offsetMs, 30100);
    });

    it("breaks ties towards the earlier instant then the newer row, not the better outcome", () => {
        const earlier = sample(-2, {id: 4, errorBytes: 60});
        const later = sample(2, {id: 5});
        const old = sample(-2, {id: 2});
        for (const rows of [[later, old, earlier], [earlier, old, later], [old, earlier, later]])
            assert.deepEqual(compare(...rows), {offsetMs: -2, failed: true});
        assert.deepEqual(compare(earlier, sample(-2, {id: 6})), {offsetMs: -2, failed: false});
        assert.deepEqual(compare(earlier, sample(1)), {offsetMs: 1, failed: false});
    });

    it("accepts genuine zero, empty error, and stored failure sentinels, not unreadable success", () => {
        assert.equal(compare(sample(10, {ping: "-1", download: -1, upload: "-1"})).failed, true);
        assert.equal(compare(sample(10, {errorBytes: "0"})).failed, false);
        assert.equal(compare(sample(10, {errorBytes: "1"})).failed, true);
        for (const upload of [null, false, " ", "junk", NaN, Infinity, -1, -2]) {
            assert.equal(compare(sample(1, {upload})), null);
            assert.equal(compare(sample(1, {upload}), sample(-5)).offsetMs, -5);
        }
    });

    it("rejects malformed IDs and timestamps, even when Date.parse would normalise one", () => {
        for (const created of [null, "", "yesterday", "2026-10-25 00:59:30", "2026-02-30T10:00:00.000Z"]) {
            assert.equal(nearestResults({...anchor, created}, [7], []), null);
            assert.equal(compare(sample(1, {created})), null);
        }
        for (const id of [0, -3, Number.MAX_SAFE_INTEGER + 1, "foo"]) assert.equal(compare(sample(1, {id})), null);
    });
});
