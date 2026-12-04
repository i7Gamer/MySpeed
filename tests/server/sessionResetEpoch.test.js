import assert from "node:assert/strict";
import {it} from "node:test";
import * as sessions from "../../server/util/session.js";
it("only accepts sessions carrying the current durable reset epoch", async () => {
    let current = "first";
    const readEpoch = async () => current;
    const old = sessions.createSession(current);
    assert.equal(await sessions.hasCurrentSession([old], readEpoch), true);
    current = "second";
    assert.equal(await sessions.hasCurrentSession([old], readEpoch), false);
    const fresh = sessions.createSession(current);
    assert.equal(await sessions.hasCurrentSession([old, fresh], readEpoch), true);
    sessions.destroyAllSessions();
    assert.equal(await sessions.hasCurrentSession([fresh], readEpoch), false);
});
it("does not read the database for absent and unrecognized sessions", async () => {
    const unexpected = () => assert.fail("no candidate session merits a database query");
    assert.equal(await sessions.hasCurrentSession([], unexpected), false);
    assert.equal(await sessions.hasCurrentSession(["not-issued"], unexpected), false);
});
it("honours local revocation while the durable check is pending", async () => {
    const token = sessions.createSession("current");
    let finish;
    const pending = sessions.hasCurrentSession([token], () => new Promise(resolve => { finish = resolve; }));
    sessions.destroySession(token);
    finish("current");
    assert.equal(await pending, false);
});
