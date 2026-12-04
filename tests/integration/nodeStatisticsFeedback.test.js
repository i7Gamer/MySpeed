import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { proxyRequest } from "../../server/controller/node.js";
import { api, bootServer } from "./helpers/boot.js";

const parentPrefix = "/stats-fixture";
const childPrefix = "/child";
const nodeBusyBody = {code: "STATISTICS_BUSY", message: "child detail", note: "not part of the wire contract"};
const rangeBody = {code: "STATISTICS_RANGE_TOO_LARGE", message: "Select a shorter period or a single target."};
const retryDate = new Date(Date.UTC(2030, 1, 1)).toUTCString();
const previousLocal = process.env.ALLOW_LOCAL_NODES;
const previousBase = process.env.BASE_PATH;
let parent, child, nodeId, childUrl;
let childRequests = 0;

before(async () => {
    process.env.ALLOW_LOCAL_NODES = "true";
    process.env.BASE_PATH = parentPrefix;
    child = http.createServer((req, res) => {
        childRequests++;
        const {pathname, searchParams} = new URL(req.url, "http://fixture.invalid");
        const reply = (status, payload, headers = {}) => {
            res.writeHead(status, {"content-type": "application/json", ...headers});
            res.end(JSON.stringify(payload));
        };
        if (pathname === childPrefix + "/api/speedtests/export") {
            res.writeHead(200, {"content-type": "text/csv", "content-disposition": 'attachment; filename="fixture.csv"'});
            return res.end("created,ping\n2026-03-01,34\n");
        }
        if (pathname === childPrefix + "/api/config")
            return reply(503, nodeBusyBody, {"retry-after": "2"});
        if (!pathname.startsWith(childPrefix + "/api/speedtests/statistics")) return reply(404, {});
        switch (searchParams.get("fixture")) {
            case "range": return reply(422, rangeBody);
            case "generic": return reply(503, {message: "Ordinary gateway outage"}, {"retry-after": "2"});
            case "auth": return reply(503, {type: "SERVER_BUSY"}, {"retry-after": "1"});
            case "unauthorized": return reply(401, {message: "Stored node password expired"});
            case "date": return reply(503, nodeBusyBody, {"retry-after": retryDate});
            case "invalid": return reply(503, nodeBusyBody, {"retry-after": "Invalid Date"});
            case "plain": return reply(503, nodeBusyBody, {"content-type": "text/plain", "retry-after": "2"});
            default: return reply(503, nodeBusyBody, {"retry-after": "2", "x-child-internal": "fixture"});
        }
    });
    await new Promise(resolve => child.listen(0, "127.0.0.1", resolve));
    parent = await bootServer();
    const {create} = await import("../../server/controller/node.js");
    childUrl = `http://127.0.0.1:${child.address().port}${childPrefix}`;
    nodeId = (await create("Statistics fixture", childUrl, null)).id;
});

after(async () => {
    if (child) await new Promise(resolve => child.close(resolve));
    await parent?.close();
    for (const [key, value] of [["ALLOW_LOCAL_NODES", previousLocal], ["BASE_PATH", previousBase]]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

const relay = (path, options) => api(parent.baseUrl + parentPrefix, `/nodes/${nodeId}${path}`, options);
const stats = "/speedtests/statistics";
const busy = (result, header) => {
    assert.equal(result.status, 503);
    assert.deepEqual(Object.keys(result.body).sort(), ["code", "message"]);
    assert.equal(result.body.code, "STATISTICS_BUSY");
    assert.match(result.body.message, /busy/i);
    assert.doesNotMatch(result.body.message, /child detail/);
    assert.equal(result.headers.get("retry-after"), header);
    assert.equal(result.headers.get("x-child-internal"), null);
};
const generic = (result) => {
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, {message: "Internal server error"});
    assert.equal(result.headers.get("retry-after"), null);
};

describe("remote statistics capacity feedback", () => {
    it("relays a typed busy answer and retry seconds through the configured node's prefixed route", async () => {
        busy(await relay(stats + "/?range=all&targets=1,2"), "2");
    });

    it("retains a valid HTTP date and drops an invalid retry hint without losing typed feedback", async () => {
        busy(await relay(stats + "?fixture=date"), retryDate);
        busy(await relay(stats + "?fixture=invalid"), null);
    });

    it("keeps an untyped 503, wrong media type, and unrelated route or method as ordinary proxy failures", async () => {
        for (const path of [stats + "?fixture=generic", stats + "?fixture=plain", "/config", stats + "/other"])
            generic(await relay(path));
        generic(await relay(stats, {method: "POST"}));
    });

    it("does not send a remote statistics read for an already closed reply", async () => {
        const before = childRequests;
        const reply = new EventEmitter();
        reply.destroyed = true;
        const unexpectedReplies = [];
        reply.status = status => { unexpectedReplies.push(status); return reply; };
        reply.setHeader = () => {};
        reply.json = () => {};
        await proxyRequest(childUrl + "/api" + stats, {
            method: "GET", headers: {}, originalUrl: `/api/nodes/${nodeId}${stats}`
        }, reply);
        assert.equal(childRequests, before);
        assert.deepEqual(unexpectedReplies, []);
    });

    it("leaves existing range, authentication and export responses alone", async () => {
        const range = await relay(stats + "?fixture=range");
        assert.equal(range.status, 422);
        assert.deepEqual(range.body, rangeBody);
        const throttled = await relay(stats + "?fixture=auth");
        assert.equal(throttled.status, 503);
        assert.equal(throttled.body.type, "SERVER_BUSY");
        assert.equal(throttled.headers.get("retry-after"), "1");
        const refused = await relay(stats + "?fixture=unauthorized");
        assert.equal(refused.status, 401);
        assert.equal(refused.headers.get("x-myspeed-node-refused"), "1");
        const exportReply = await relay("/speedtests/export");
        assert.equal(exportReply.status, 200);
        assert.equal(exportReply.text, "created,ping\n2026-03-01,34\n");
        assert.equal(exportReply.headers.get("content-disposition"), 'attachment; filename="fixture.csv"');
    });
});
