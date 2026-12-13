import {it, before, after} from "node:test";
import assert from "node:assert/strict";
import {bootServer, api, seedTarget, seedTests} from "./helpers/boot.js";

let server, target;
before(async () => {
    server = await bootServer();
    target = (await seedTarget()).id;
    await seedTests(server.tests, [
        {created: "2025-08-03T22:30:00.000Z", download: 80, targetId: target},
        {created: "2025-08-03T22:35:00.000Z", download: 30},
        {created: "2025-07-27T22:30:00.000Z", download: 120, targetId: target}
    ]);
});
after(async () => await server?.close());

const get = async query => {
    const {body, status} = await api(server.baseUrl, "/speedtests/statistics?tz=Europe/Zurich&" + query);
    assert.equal(status, 200);
    return body;
};

it("opts in only on the single current window and reuses the same range and target", async () => {
    const query = "from=2025-08-04&to=2025-08-10&compare=previous&target=" + target;
    const plain = await get(query);
    assert.ok(!Object.hasOwn(plain, "weekdayHours"));
    const {weekdayHours, ...rest} = await get(query + "&weekdayHours=1");
    assert.deepEqual(rest, plain);
    assert.equal(rest.previous.download.avg, 120);
    assert.ok(!Object.hasOwn(rest.previous, "weekdayHours"));
    assert.equal(weekdayHours.length, 168);
    assert.deepEqual(weekdayHours.filter(Boolean), [weekdayHours[24]]);
    assert.deepEqual(weekdayHours[24], {count: 1, download: 80, samples: [
        {at: Date.parse("2025-08-03T22:30:00.000Z"), download: 80}
    ]});
    const all = await get("range=all&weekdayHours=1");
    assert.equal(all.weekdayHours[24].count, 3);
});

it("does not multiply the grid across targets or interpret a repeated flag as opt-in", async () => {
    const batch = await get("range=all&weekdayHours=1&targets=" + target);
    assert.ok(!Object.hasOwn(batch.byTarget[target], "weekdayHours"));
    const plain = await get("range=all&weekdayHours=1&weekdayHours=0");
    assert.ok(!Object.hasOwn(plain, "weekdayHours"));
});
