import { afterEach, beforeEach, it } from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import { restoreHistoryFile } from "@/common/utils/HistoryRestore";
import { stubHistoryRestoreStore } from "../helpers/historyRestoreStore.js";
import { removeStored, writeStored } from "@/common/utils/Storage";

const HEADER = "X-MySpeed-History-Import";
const row = (id) => ({id, created: "2020-01-01T00:00:00.000Z", ping: 1, download: 2, upload: 3});
const json = (body, status = 200) => new Response(JSON.stringify(body), {status});
const completed = {state: "complete", total: 1, imported: 1, skipped: 0};
const realFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const useStorage = value => Object.defineProperty(globalThis, "localStorage", {configurable: true, value});
const denied = () => { throw new DOMException("Site storage blocked", "SecurityError"); };

const fakeStorage = () => {
    const data = new Map();
    return {
        getItem: key => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, String(value)),
        removeItem: key => data.delete(key)
    };
};

let store;
beforeEach(() => {
    useStorage(fakeStorage());
    store = stubHistoryRestoreStore();
});
afterEach(() => {
    store.restore();
    globalThis.fetch = realFetch;
    useStorage(fakeStorage());
    removeStored("currentNode");
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else delete globalThis.localStorage;
});

it("recovers a committed result without sending the history again after a lost response", async () => {
    const calls = [];
    globalThis.fetch = async (url, {method, headers, body}) => {
        calls.push({url, method, headers, body});
        if (calls.length === 1) return json({state: "not-started"});
        if (method === "PUT") throw new TypeError("Lost response");
        return json(completed);
    };

    const payload = [row(1)];
    assert.deepEqual(await restoreHistoryFile(payload), completed);
    assert.deepEqual(calls.map(({method}) => method), ["GET", "PUT", "GET"]);
    assert.equal(calls[0].url, calls[2].url);
    assert.ok(calls[0].url.endsWith(calls[1].headers[HEADER]));
    assert.equal(calls[1].url, "/api/storage/tests/history/import");
    assert.equal(calls[1].body, JSON.stringify(payload));
});

it("keeps the retry ID and requires an explicit repeat for a recognised completion", async () => {
    const payload = [row(2)];
    const ids = [];
    let finished = false;
    globalThis.fetch = async (_url, {method, headers}) => {
        if (method === "GET") return json({state: "paused"});
        ids.push(headers[HEADER]);
        return finished ? json(completed) : json({message: "Persistence unavailable"}, 500);
    };

    assert.deepEqual(await restoreHistoryFile(payload), {state: "unconfirmed"});
    finished = true;
    assert.deepEqual(await restoreHistoryFile(payload), completed);
    const again = await restoreHistoryFile(payload);
    assert.deepEqual(again, {state: "confirmation-required",
        confirmation: {state: "acknowledged", id: ids[1]}});
    assert.deepEqual(ids, [ids[0], ids[0]]);
    assert.deepEqual(await restoreHistoryFile(payload, null, again.confirmation), completed);
    assert.notEqual(ids[1], ids[2]);
});

it("keeps an empty local node on /api and shares its receipt with numeric zero", async () => {
    writeStored("currentNode", "9");
    const payload = [row(4)];
    const calls = [];
    globalThis.fetch = async (url, {method, headers, body, cache}) => {
        calls.push({url, method, body, cache, id: headers[HEADER]});
        if (method === "GET") return json({state: "not-started"});
        return json(completed);
    };

    assert.deepEqual(await restoreHistoryFile(payload, ""), completed);
    assert.deepEqual(calls.map(({url}) => url), [
        `/api/storage/tests/history/import/${calls[1].id}`, "/api/storage/tests/history/import"
    ]);
    assert.equal(calls[0].cache, "no-store");
    assert.equal(calls[1].body, JSON.stringify(payload));
    assert.deepEqual(await restoreHistoryFile(payload, 0), {
        state: "confirmation-required", confirmation: {state: "acknowledged", id: calls[1].id}
    });
    assert.equal(calls.length, 2, "the same local receipt must prevent an accidental second upload");
});

it("does not send a non-idempotent PUT to an older node", async () => {
    const calls = [];
    globalThis.fetch = async (_url, {method}) => {
        calls.push(method);
        return new Response("Not found", {status: 404});
    };
    assert.deepEqual(await restoreHistoryFile([row(3)]), {state: "unsupported"});
    assert.deepEqual(calls, ["GET"]);
});

it("keeps both the upload and recovery on the node it started on", async () => {
    writeStored("currentNode", "3");
    const urls = [];
    globalThis.fetch = async (url, {method}) => {
        urls.push(url);
        if (urls.length === 1) {
            // Switching settings while a request is in flight cannot send
            // this file to a different node after preflight.
            writeStored("currentNode", "9");
            return json({state: "not-started"});
        }
        if (method === "PUT") throw new TypeError("Lost response");
        return json(completed);
    };
    assert.deepEqual(await restoreHistoryFile([row(4)]), completed);
    assert.equal(urls.length, 3);
    assert.ok(urls.every(url => url.startsWith("/api/nodes/3/")));
});

it("refuses before any network request when the browser denies durable storage access", async () => {
    store.restore();
    Object.defineProperty(globalThis, "indexedDB", {configurable: true, get: denied});
    const requests = [];
    globalThis.fetch = async (_url, {method}) => {
        requests.push(method);
        return json({state: "not-started"});
    };

    assert.deepEqual(await restoreHistoryFile([row(5)]), {state: "storage-unavailable"});
    assert.deepEqual(requests, []);
});

it("does not check or upload a file if a new durable claim cannot commit", async () => {
    store.faults.create = new DOMException("Full", "QuotaExceededError");
    const requests = [];
    globalThis.fetch = async (_url, {method}) => {
        requests.push(method);
        return json({state: "not-started"});
    };

    assert.deepEqual(await restoreHistoryFile([row(5)]), {state: "storage-unavailable"});
    assert.deepEqual(requests, []);
    assert.equal(store.records.size, 0);
});

it("also refuses if storage is lost while a positive capability check is in flight", async () => {
    const requests = [];
    globalThis.fetch = async (_url, {method}) => {
        requests.push(method);
        if (method === "GET") {
            store.faults.read = new DOMException("Site storage blocked", "SecurityError");
            return json({state: "not-started"});
        }
        return json(completed);
    };

    assert.deepEqual(await restoreHistoryFile([row(6)]), {state: "storage-unavailable"});
    assert.deepEqual(requests, ["GET"]);
});

it("retains the same persisted attempt without rewriting it during a full-quota retry", async () => {
    const payload = [row(7)];
    const ids = [];
    let retried = false;
    globalThis.fetch = async (_url, {method, headers}) => {
        if (method === "GET") return json({state: "paused"});
        ids.push(headers[HEADER]);
        return retried ? json(completed) : json({message: "Write interrupted"}, 500);
    };

    assert.deepEqual(await restoreHistoryFile(payload), {state: "unconfirmed"});
    store.faults.create = new DOMException("Full", "QuotaExceededError");
    retried = true;
    assert.deepEqual(await restoreHistoryFile(payload), completed);
    assert.deepEqual(ids, [ids[0], ids[0]]);
    assert.deepEqual([...store.records.values()], [{state: "acknowledged", id: ids[0]}]);
});

it("does not retire or overwrite a newer pending ID when acknowledging an older attempt", async () => {
    const payload = [row(8)];
    const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const key = `historyImport:/api:${digest}`;
    const older = randomUUID();
    const newer = randomUUID();
    store.records.set(key, older);
    const calls = [];
    globalThis.fetch = async (url, {method}) => {
        calls.push({url, method});
        if (calls.length === 1) {
            store.records.set(key, newer);
            return json({state: "not-started"});
        }
        return json(completed);
    };

    assert.deepEqual(await restoreHistoryFile(payload), completed);
    assert.deepEqual(calls.map(call => call.method), ["GET", "GET"]);
    assert.ok(calls.every(call => call.url.endsWith(older)));
    assert.equal(store.records.get(key), newer);
});

it("shares one key across overlapping starts and gives a deliberate repeat a fresh key", async () => {
    const payload = [row(9)];
    const scopes = [Promise.withResolvers(), Promise.withResolvers()];
    const bothStarted = Promise.withResolvers();
    const probes = [];
    const writes = [];
    let completedFirst = false;
    globalThis.fetch = (url, {method, headers}) => {
        if (method === "PUT") {
            writes.push({url, id: headers[HEADER]});
            completedFirst = true;
            return json(completed);
        }
        const fromBeforeAcknowledgment = probes.length < 2;
        probes.push(url);
        if (fromBeforeAcknowledgment) {
            if (probes.length === 2) bothStarted.resolve();
            return scopes[probes.length - 1].promise;
        }
        return url === probes[0] && completedFirst ? json(completed) : json({state: "not-started"});
    };
    const first = restoreHistoryFile(payload);
    const second = restoreHistoryFile(payload);
    await bothStarted.promise;
    scopes[0].resolve(json({state: "not-started"}));
    // Transaction scheduling does not promise which call enters the GET first.
    const settled = Promise.race([first, second]);
    assert.deepEqual(await settled, completed);
    scopes[1].resolve(json({state: "not-started"}));
    assert.deepEqual(await Promise.all([first, second]), [completed, completed]);
    assert.equal(probes[0], probes[1]);
    assert.equal(writes.length, 1);

    const again = await restoreHistoryFile(payload);
    assert.deepEqual(again, {state: "confirmation-required",
        confirmation: {state: "acknowledged", id: writes[0].id}});
    assert.equal(writes.length, 1);
    assert.deepEqual(await restoreHistoryFile(payload, null, again.confirmation), completed);
    assert.equal(writes.length, 2);
    assert.ok(writes.every(write => write.url === "/api/storage/tests/history/import"));
    assert.notEqual(writes[0].id, writes[1].id);
});

it("keeps the claim if the keyed-only upload disappears after the capability read", async () => {
    const calls = [];
    const payload = [row(10)];
    let rolledBack = true;
    globalThis.fetch = async (url, {method, headers}) => {
        calls.push({url, method, id: headers[HEADER]});
        if (method === "GET") return json({state: "not-started"});
        return rolledBack ? json({message: "Route not found"}, 404) : json(completed);
    };
    assert.deepEqual(await restoreHistoryFile(payload), {state: "unsupported"});
    assert.equal(store.records.size, 1);
    rolledBack = false;
    assert.deepEqual(await restoreHistoryFile(payload), completed);
    assert.deepEqual(calls.map(({method}) => method), ["GET", "PUT", "GET", "PUT"]);
    assert.equal(calls[0].url, calls[2].url);
    assert.equal(calls[1].id, calls[3].id);
    assert.ok(calls.filter(call => call.method === "PUT")
        .every(call => call.url === "/api/storage/tests/history/import"));
});

it("keeps an already-started restore behind the same acknowledgment when its database open finishes late", {timeout: 5_000}, async () => {
    const payload = [row(11)];
    const firstProbe = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const probes = [];
    const ids = [];
    globalThis.fetch = (url, {method, headers}) => {
        if (method === "PUT") {
            ids.push(headers[HEADER]);
            return json(completed);
        }

        probes.push(url);
        if (probes.length === 1) {
            firstProbe.resolve();
            return reply.promise;
        }
        return json({state: "not-started"});
    };

    const first = restoreHistoryFile(payload);
    await firstProbe.promise;
    const held = store.holdNextOpen();
    const alreadyStarted = restoreHistoryFile(payload);
    try {
        await held.entered;
        reply.resolve(json({state: "not-started"}));
        assert.deepEqual(await first, completed);
    } finally {
        reply.resolve(json({state: "not-started"}));
        held.release();
    }

    const second = await alreadyStarted;
    assert.equal(ids.length, 1, "a picker that started before the first acknowledgment cannot upload again");
    assert.equal(probes.length, 1, "the acknowledgment is already known durably in this browser");
    assert.deepEqual(second, {state: "confirmation-required",
        confirmation: {state: "acknowledged", id: ids[0]}});
});

it("consumes one exact acknowledged ID; a stale repeat confirmation cannot create or join a second attempt", {timeout: 5_000}, async () => {
    const payload = [row(12)];
    const ids = [];
    const firstRepeatWrite = Promise.withResolvers();
    const releaseRepeat = Promise.withResolvers();
    let holdRepeat = false;
    globalThis.fetch = async (_url, {method, headers}) => {
        if (method === "GET") return json({state: "not-started"});
        ids.push(headers[HEADER]);
        if (holdRepeat && ids.length === 2) {
            firstRepeatWrite.resolve();
            await releaseRepeat.promise;
        }
        return json(completed);
    };

    assert.deepEqual(await restoreHistoryFile(payload), completed);
    const initial = await restoreHistoryFile(payload);
    assert.equal(initial.state, "confirmation-required");
    holdRepeat = true;
    const repeat = restoreHistoryFile(payload, null, initial.confirmation);
    try {
        await firstRepeatWrite.promise;
        assert.deepEqual(await restoreHistoryFile(payload, null, initial.confirmation),
            {state: "confirmation-expired"});
        assert.equal(ids.length, 2);
    } finally {
        releaseRepeat.resolve();
    }

    assert.deepEqual(await repeat, completed);
    assert.deepEqual(await restoreHistoryFile(payload, null, initial.confirmation),
        {state: "confirmation-expired"});
    assert.equal(new Set(ids).size, 2);
    assert.equal(store.records.size, 1, "a repeat replaces its own key, not another receipt");
});

it("requires an explicit resume for an interrupted repeat and reuses only that operation's ID", async () => {
    const payload = [row(13)];
    const requests = [];
    let fail = false;
    globalThis.fetch = async (url, {method, headers}) => {
        requests.push({url, method, id: headers[HEADER]});
        if (method === "GET") return json({state: "paused"});
        return fail ? json({message: "Import interrupted"}, 500) : json(completed);
    };

    assert.deepEqual(await restoreHistoryFile(payload), completed);
    const first = await restoreHistoryFile(payload);
    assert.equal(first.state, "confirmation-required");
    fail = true;
    assert.deepEqual(await restoreHistoryFile(payload, null, first.confirmation), {state: "unconfirmed"});
    const total = requests.length;
    const repeatId = requests.findLast(({method}) => method === "PUT").id;
    const resume = await restoreHistoryFile(payload);
    assert.equal(requests.length, total, "the ordinary picker does not silently adopt a pending repeat");
    assert.deepEqual(resume, {state: "confirmation-required",
        confirmation: {state: "repeat-pending", id: repeatId}});
    fail = false;
    assert.deepEqual(await restoreHistoryFile(payload, null, resume.confirmation), completed);
    assert.deepEqual(requests.slice(total), [
        {url: `/api/storage/tests/history/import/${repeatId}`, method: "GET", id: undefined},
        {url: "/api/storage/tests/history/import", method: "PUT", id: repeatId}
    ]);
});

it("cannot use another destination's confirmation to send an import", async () => {
    const payload = [row(14)];
    const requests = [];
    globalThis.fetch = async (url, {method}) => {
        requests.push({url, method});
        return method === "GET" ? json({state: "not-started"}) : json(completed);
    };
    const nodeA = 7, nodeB = 9;
    assert.deepEqual(await restoreHistoryFile(payload, nodeA), completed);
    const repeatA = await restoreHistoryFile(payload, nodeA);
    assert.equal(repeatA.state, "confirmation-required");
    const total = requests.length;
    assert.deepEqual(await restoreHistoryFile(payload, nodeB, repeatA.confirmation),
        {state: "confirmation-expired"});
    assert.equal(requests.length, total);
    assert.deepEqual(await restoreHistoryFile(payload, nodeB), completed);
    assert.equal(store.records.size, 2, "ordinary first use of a different destination remains independent");
    assert.ok(requests.slice(total).every(({url}) => url.startsWith(`/api/nodes/${nodeB}/`)));
});

it("does not start over if the browser cannot record an acknowledgment after the server commits", async () => {
    const payload = [row(15)];
    const calls = [];
    let wrote = false;
    globalThis.fetch = async (url, {method, headers}) => {
        calls.push({url, method, id: headers[HEADER]});
        if (method === "GET") return json(wrote ? completed : {state: "not-started"});
        wrote = true;
        store.faults.write = new DOMException("Full", "QuotaExceededError");
        return json(completed);
    };

    assert.deepEqual(await restoreHistoryFile(payload), completed, "the server already confirmed the import");
    assert.equal(store.records.size, 1);
    store.faults.write = undefined;
    assert.deepEqual(await restoreHistoryFile(payload), completed);
    assert.deepEqual(calls.map(call => call.method), ["GET", "PUT", "GET"]);
    assert.equal(calls[2].url, calls[0].url);
    assert.deepEqual(await restoreHistoryFile(payload), {state: "confirmation-required",
        confirmation: {state: "acknowledged", id: calls[1].id}});
    assert.equal(calls.length, 3);
});
