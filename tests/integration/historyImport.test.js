import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer, api } from "./helpers/boot.js";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");

let server;
let testModel;

before(async () => {
    server = await bootServer();
    testModel = (await import("../../server/models/Speedtests.js")).default;
});

after(async () => {
    await server?.close();
});

const row = (index) => ({
    type: "auto",
    created: `2020-01-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
    ping: 10,
    download: 100,
    upload: 50
});

const history = (count) => Array.from({length: count}, (unused, index) => row(index));

const importHistory = (payload, operationId) => api(server.baseUrl,
    operationId ? "/storage/tests/history/import" : "/storage/tests/history", {
    method: "PUT",
    headers: {
        "Content-Type": "application/json",
        ...(operationId ? {"X-MySpeed-History-Import": operationId} : {})
    },
    body: JSON.stringify(payload)
});
const importStatus = operationId => api(server.baseUrl, `/storage/tests/history/import/${operationId}`);

/**
 * The check that stands in for the model's own validation.
 *
 * create() validates before it writes and bulkCreate() does not, so batching the
 * import moved the only guard onto NUMERIC_COLUMNS - the list the loop tests
 * every row against before the row is ever queued. Measured, that costs nothing
 * today: every DOUBLE column in the model is on that list, so a value the model
 * would have refused is skipped before the write either way, and turning
 * validation back on for the batch was 51% slower for no change in what is
 * stored.
 *
 * What it does cost is a coupling between two lists that have to stay in step.
 * A DOUBLE column added to the model and forgotten here would be the jitter bug
 * again, which the list's own comment describes: the series is filtered on null
 * rather than on being a number, so a text value is summed and the whole range's
 * average comes back NaN.
 */
describe("the columns a restore checks before writing", () => {
    it("covers every measurement column the model has", () => {
        const source = fs.readFileSync(
            path.join(ROOT, "server", "controller", "speedtests.js"), "utf8");
        const declared = source.match(/const NUMERIC_COLUMNS = \[([\s\S]*?)];/);

        assert.notEqual(declared, null, "NUMERIC_COLUMNS is no longer a literal list");

        const checked = [...declared[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
        const doubles = Object.entries(testModel.rawAttributes)
            .filter(([, attribute]) => /DOUBLE|FLOAT|DECIMAL/.test(attribute.type.constructor.key ?? ""))
            .map(([name]) => name);

        assert.notEqual(doubles.length, 0, "the model declares no measurement columns at all");
        assert.deepEqual(doubles.filter((column) => !checked.includes(column)), [],
            "a measurement column is written without being checked for being a number, "
            + "and bulkCreate does not validate - so a text value reaches the column and every average over it is NaN");
    });
});

describe("importing a history", () => {
    it("writes every row it was given", async () => {
        await testModel.destroy({where: {}});

        const {status, body} = await importHistory(history(2_000));

        assert.equal(status, 200);
        assert.deepEqual({imported: body.imported, skipped: body.skipped}, {imported: 2_000, skipped: 0});
        assert.equal(await testModel.count(), 2_000);
    });

    it("admits a real keyed import above the ordinary body parser limit", async () => {
        await testModel.destroy({where: {}});
        const backup = history(2_000);
        assert.ok(Buffer.byteLength(JSON.stringify(backup)) > 100 * 1024);
        const reply = await importHistory(backup, randomUUID());
        assert.equal(reply.status, 200, reply.text);
        assert.deepEqual(reply.body, {state: "complete", total: 2_000, imported: 2_000, skipped: 0});
        assert.equal(await testModel.count(), 2_000);
    });

    it("does not silently treat a keyed caller on the legacy route as an unkeyed import", async () => {
        await testModel.destroy({where: {}});
        const id = randomUUID();
        const reply = await api(server.baseUrl, "/storage/tests/history", {
            method: "PUT", headers: {"content-type": "application/json", "X-MySpeed-History-Import": id},
            body: JSON.stringify([row(0)])
        });
        assert.equal(reply.status, 400, reply.text);
        assert.deepEqual((await importStatus(id)).body, {state: "not-started"});
        assert.equal(await testModel.count(), 0);
    });

    it("resumes after a later chunk failed without repeating the earlier commit", async (t) => {
        await testModel.destroy({where: {}});
        const operationId = randomUUID();
        const payload = history(1_001);
        const transaction = server.db.transaction.bind(server.db);
        const failure = t.mock.method(server.db, "transaction", async (callback) => {
            if (await testModel.count() === 1_000) throw new Error("Simulated unavailable database");
            return transaction(callback);
        });

        try {
            const first = await importHistory(payload, operationId);
            assert.equal(first.status, 500);
            assert.equal(await testModel.count(), 1_000);
        } finally {
            failure.mock.restore();
        }

        const retry = await importHistory(payload, operationId);
        assert.equal(retry.status, 200);
        assert.equal(await testModel.count(), 1_001, "retry wrote a chunk that already committed");
        assert.deepEqual([retry.body.imported, retry.body.skipped], [1_001, 0]);
    });

    it("replays the stored result if the caller loses the last response", async () => {
        await testModel.destroy({where: {}});
        const operationId = randomUUID();
        const payload = [row(0), null, row(0)];

        assert.equal((await importHistory(payload, operationId)).status, 200);
        const retry = await importHistory(payload, operationId);
        assert.equal(await testModel.count(), 2, "same measurements should only be appended once per operation");
        assert.deepEqual([retry.body.imported, retry.body.skipped], [2, 1]);

        const status = await importStatus(operationId);
        assert.equal(status.status, 200);
        assert.deepEqual(status.body, {state: "complete", total: 3, imported: 2, skipped: 1});
        assert.equal((await importHistory(payload, randomUUID())).status, 200);
        assert.equal(await testModel.count(), 4, "new operations still append");
    });

    it("rejects reusing an operation for different rows", async () => {
        await testModel.destroy({where: {}});
        const operationId = randomUUID();
        assert.equal((await importHistory([row(0)], operationId)).status, 200);
        assert.equal((await importHistory([row(1)], operationId)).status, 409);
        assert.equal(await testModel.count(), 1);
    });

    it("rolls back the rows when their checkpoint is refused", async t => {
        await testModel.destroy({where: {}});
        const operationId = randomUUID();
        const receiptModel = (await import("../../server/models/HistoryImport.js")).default;
        const refusal = t.mock.method(receiptModel, "update", () => [0]);
        try {
            assert.equal((await importHistory([row(0)], operationId)).status, 500);
            assert.equal(await testModel.count(), 0);
            assert.deepEqual((await importStatus(operationId)).body,
                {state: "paused", total: 1, imported: 0, skipped: 0});
        } finally {
            refusal.mock.restore();
        }
        assert.equal((await importHistory([row(0)], operationId)).status, 200);
        assert.equal(await testModel.count(), 1);
    });

    it("does not checkpoint an operational failure as a bad source row", async t => {
        await testModel.destroy({where: {}});
        const operationId = randomUUID();
        const payload = [row(0), {...row(1), resultId: {}}, row(2)];
        const create = testModel.create.bind(testModel);
        const refusal = t.mock.method(testModel, "create", async (entry, options) => {
            if (entry.created === row(2).created) throw new Error("Simulated unavailable writer");
            return create(entry, options);
        });
        try {
            assert.equal((await importHistory(payload, operationId)).status, 500);
            assert.equal(await testModel.count(), 0, "failed fallback chunk must roll back completely");
            assert.deepEqual((await importStatus(operationId)).body,
                {state: "paused", total: 3, imported: 0, skipped: 0});
        } finally {
            refusal.mock.restore();
        }
        const retry = await importHistory(payload, operationId);
        assert.equal(retry.status, 200);
        assert.deepEqual([retry.body.imported, retry.body.skipped], [2, 1]);
        assert.equal(await testModel.count(), 2);
    });

    it("does not append concurrent retries or keep receipts after clearing history", async () => {
        await testModel.destroy({where: {}});
        const operationId = randomUUID();
        const payload = history(1_001);
        const replies = await Promise.all([
            importHistory(payload, operationId), importHistory(payload, operationId)
        ]);
        assert.equal(replies.some(result => result.status === 200), true);
        assert.equal(replies.every(result => [200, 202].includes(result.status)), true);
        assert.equal(await testModel.count(), payload.length);
        assert.equal((await api(server.baseUrl, "/storage/tests/history", {method: "DELETE"})).status, 200);
        assert.deepEqual((await importStatus(operationId)).body, {state: "not-started"});
        assert.equal(await testModel.count(), 0);
    });

    /**
     * A negative quality figure is not a reading, wherever the file got it.
     *
     * The live write path already says so: every nullable figure goes through
     * usableFigure and every byte count through byteCount, so a run cannot
     * store a negative jitter. The import checked only "is a finite number",
     * which admits the -1 placeholders a hand-edited or third-party file
     * carries - and a negative byte count *subtracts* from the data-used
     * total, while a negative jitter draws a dip below zero on the chart.
     *
     * The required three stay untouched: -1 across ping, download and upload
     * is how a failed run is stored, and the import must keep restoring those.
     */
    it("stores a negative quality figure as unmeasured, the way a run would", async () => {
        await testModel.destroy({where: {}});

        const {status} = await importHistory([{...row(0),
            jitter: -1, packetLoss: -2, downloadLatency: -3, uploadLatency: -4,
            bytesDownloaded: -1_000_000, bytesUploaded: -5, time: -30}]);

        assert.equal(status, 200);

        const [stored] = await testModel.findAll();
        for (const column of ["jitter", "packetLoss", "downloadLatency", "uploadLatency",
            "bytesDownloaded", "bytesUploaded", "time"])
            assert.equal(stored[column], null,
                `${column} kept a negative figure the live path would have refused`);
    });

    it("still restores a failed run's -1 placeholders", async () => {
        await testModel.destroy({where: {}});

        const {status} = await importHistory([{...row(0),
            ping: -1, download: -1, upload: -1, error: "no route to host"}]);

        assert.equal(status, 200);

        const [stored] = await testModel.findAll();
        assert.equal(stored.ping, -1, "the failure placeholder was rewritten");
        assert.equal(stored.error, "no route to host");
    });

    /**
     * The required three cannot be nulled - the columns are NOT NULL - and a
     * negative one beside good figures is a row that is neither a failure nor
     * a measurement: the live path refuses exactly this shape through
     * impossibleMeasurement and records a failed run instead. A file's row
     * carries no run to fail, so it is skipped and counted, the way every
     * other unusable row is - stored, every reader believed it: the average,
     * the grade, the export, and the alert gate, which reads a download of
     * minus one megabit as an outage.
     */
    it("skips a row that claims success over an impossible measurement", async () => {
        await testModel.destroy({where: {}});

        const {status, body} = await importHistory([
            {...row(0), download: -1},
            {...row(1), ping: -0.5},
            row(2)
        ]);

        assert.equal(status, 200);
        assert.deepEqual({imported: body.imported, skipped: body.skipped}, {imported: 1, skipped: 2},
            "a row no run could have produced was restored as a measurement");
        assert.equal(await testModel.count(), 1);
    });

    // All three placeholders with no error text is still a failed run - that
    // is the shape isFailedTest names without needing the message - and a
    // history from an instance whose error column was lost must keep its
    // failures.
    it("keeps an errorless failed run, which is not an impossible row", async () => {
        await testModel.destroy({where: {}});

        const {status, body} = await importHistory([{...row(0), ping: -1, download: -1, upload: -1}]);

        assert.equal(status, 200);
        assert.equal(body.imported, 1, "a failed run without its message was thrown away");
    });

    // Zero is deliberately not impossible: a line that carried nothing in the
    // time allowed is a real reading, and what an outage looks like.
    // The change log picks "the newest earlier address of this family" by
    // shape, and a stored "" or "unknown" shadowed the real one behind it.
    it("stores a connection identity only where the file holds one", async () => {
        await testModel.destroy({where: {}});

        const rows = [
            {...row(0), externalIp: " 203.0.113.10 ", isp: " Old Net "},
            {...row(1), externalIp: "", isp: ""},
            {...row(2), externalIp: "unknown", isp: "   "}
        ];

        const {status} = await importHistory(rows);
        assert.equal(status, 200);

        const stored = await testModel.findAll({raw: true, order: [["created", "ASC"]]});
        assert.deepEqual(stored.map((entry) => [entry.externalIp, entry.isp]),
            [["203.0.113.10", "Old Net"], [null, null], [null, null]]);
    });

    it("keeps a measured zero", async () => {
        await testModel.destroy({where: {}});

        const {status, body} = await importHistory([{...row(0), download: 0}]);

        assert.equal(status, 200);
        assert.equal(body.imported, 1, "an outage's honest zero was skipped as corrupt");
    });

    /**
     * A row the database itself refuses must not take the rest down with it.
     *
     * Everything the payload can get wrong is caught by the checks above the
     * write - a bad `type`, a malformed `created`, a value that is not a number
     * - and those are counted as skipped without ever reaching the database. So
     * this is about the other kind: a row that passes all of them and is refused
     * on the way in. Whatever the rows are written in, one refusal has to cost
     * one row.
     */
    it("keeps the rest of a batch when one row is refused", async () => {
        await testModel.destroy({where: {}});

        const payload = history(600);
        /*
         * An object where a string belongs, which the column's own validator
         * refuses - the same shape that made an over-long integration name a
         * 500. It has to be a column nothing above the write looks at, and it
         * has to be one sqlite actually refuses: sqlite is typeless, so an
         * over-long string is stored happily and would prove nothing here.
         */
        payload[300].resultId = {};

        const {status, body} = await importHistory(payload);

        assert.equal(status, 200);
        assert.equal(body.imported, 599,
            `one refused row cost ${600 - body.imported} rows, so the batch it was in went down with it`);
        assert.equal(body.skipped, 1);
        assert.equal(await testModel.count(), 599);
    });

    /**
     * And the server answers something else while it is writing.
     *
     * The import is one statement per row inside one transaction, and the sqlite
     * driver is synchronous - node:sqlite's DatabaseSync, resolved through
     * process.nextTick - so `await` never leaves the microtask queue and the
     * event loop does not turn once for the whole import. Nothing else is
     * served: not another request, not a timer, and not the container
     * healthcheck, which then times out and restarts the container in the middle
     * of the write.
     *
     * That is not only an attacker's lever. A genuine multi-year history is
     * hundreds of thousands of rows - a test a minute is half a million a year -
     * so this is what an ordinary restore does.
     *
     * Asked without a stopwatch: the question is whether /api/health is answered
     * *before* the import finishes, not how many milliseconds either took. On a
     * blocked loop the health request cannot be answered until the import
     * releases the loop, so it necessarily lands after it.
     */
    it("keeps answering other requests while it writes", async () => {
        await testModel.destroy({where: {}});

        let importDone = false;
        const importing = importHistory(history(20_000)).then((result) => {
            importDone = true;
            return result;
        });

        // Long enough for the request to arrive and the writing to start.
        await new Promise((resolve) => setTimeout(resolve, 100));

        const health = await api(server.baseUrl, "/health");

        assert.equal(importDone, false,
            "the health check was only answered once the import had finished, so nothing else was served for its whole duration");
        assert.equal(health.status, 200);

        const {status, body} = await importing;
        assert.equal(status, 200);
        assert.equal(body.imported, 20_000, "the rows did not all arrive");
    });

    /**
     * And it does not refuse the writes it now lets through.
     *
     * The turn of the event loop is between the chunks, never inside one, and
     * this is the reason. sqlite refuses a second writer while a transaction
     * holds the lock, and it refuses rather than waits - "database is locked",
     * immediately. So an import that yielded while its own transaction was open
     * would answer the healthcheck and drop the scheduled speedtest that
     * finished during it, which is a worse bargain than the freeze.
     *
     * The writes go through the same process and the same sequelize instance the
     * server uses, so this is the collision a scheduled test would have, not a
     * model of one.
     */
    it("does not refuse another write while it is writing", async () => {
        await testModel.destroy({where: {}});

        let importDone = false;
        const importing = importHistory(history(20_000)).then((result) => {
            importDone = true;
            return result;
        });

        await new Promise((resolve) => setTimeout(resolve, 100));

        const refused = [];
        let attempted = 0;

        while (!importDone && attempted < 20) {
            attempted++;
            await testModel
                .create({type: "custom", created: "2021-06-06T06:06:06.000Z", ping: 1, download: 1, upload: 1})
                .catch((error) => refused.push(error.message));
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        await importing;

        assert.ok(attempted > 0, "the import finished before a single write could be attempted against it");
        assert.deepEqual(refused, [],
            `${refused.length} of ${attempted} writes made during the import were refused outright`);
    });
});
