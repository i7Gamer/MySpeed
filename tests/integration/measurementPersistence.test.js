import {after, afterEach, before, beforeEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {mkdir, readFile} from "node:fs/promises";
import path from "node:path";
import Sequelize from "sequelize";
import {api, bootServer, seedTarget, seedTests, waitFor} from "./helpers/boot.js";

describe("a measured speedtest whose database receipt is missing", () => {
    let server, runner, edges, targets, active, hook, wan;
    const runnerUrl = new URL("../../server/tasks/speedtest.js", import.meta.url).href;
    const edge = new URL("./fixtures/measurementEdges.js", import.meta.url).href;
    const writes = [];
    const tracked = (name) => edges.events.filter(event => event.name === name);
    const assertNoMemberEvents = () => {
        assert.deepEqual(edges.events.map(event => event.name), ["start"],
            "an unconfirmed insert is neither a stored result, a recovery, nor evidence of a failed line");
    };

    before(async () => {
        // Redirect only the runner's provider and notification edges. The
        // fixture re-exports the real stored-history check used by this round.
        hook = registerHooks({resolve(specifier, context, next) {
            return context.parentURL === runnerUrl && ["../util/speedtest.js", "./integrations.js"].includes(specifier)
                ? {url: edge, shortCircuit: true} : next(specifier, context);
        }});
        server = await bootServer();
        runner = await import(runnerUrl);
        edges = await import(edge);
        targets = await import("../../server/controller/targets.js");
        active = await import("../../server/util/activeRound.js");
    });
    after(async () => { hook?.deregister(); await server?.close(); });

    beforeEach(async () => {
        edges.probes.length = edges.events.length = writes.length = 0;
        edges.failingTargets.clear();
        (await import("../../server/util/rateLimitBackoff.js")).clearBackoff("ookla");
        await seedTests(server.tests, []);
        wan = await seedTarget({name: "WAN", provider: "ookla", serverId: "91", alerts: true});
    });
    afterEach(() => {
        for (const stage of ["beforeCreate", "afterCreate"]) server.tests.removeHook(stage, "receipt");
    });

    // A real INSERT can complete before its caller sees an error. Inject at
    // the two ORM boundaries on an isolated database, not in the decision code.
    const refuse = (stage, target = wan, cause = new Error("synthetic write receipt unavailable")) =>
        server.tests.addHook(stage, "receipt", row => {
            writes.push({targetId: row.targetId, error: row.error});
            if (row.targetId === target.id && row.error == null) throw cause;
        });

    it("logs the original database diagnosis and stack without printing bound values", async (t) => {
        const logDir = path.join(server.dataDir, "data", "logs");
        await mkdir(logDir, {recursive: true});
        const secret = "synthetic-record-content";
        const item = new Sequelize.ValidationErrorItem(`Value ${secret} exceeds the limit`, "ignored",
            "download", secret, null, "Validation max");
        const cause = new Sequelize.ValidationError("Validation error", [item]);
        cause.parent = {code: "SQLITE_CONSTRAINT", message: `Driver text: ${secret}`};
        cause.sql = `INSERT INTO speedtests (download) VALUES ('${secret}')`;
        cause.parameters = [secret];
        const consoleError = t.mock.method(console, "error", () => {});
        refuse("beforeCreate", wan, cause);

        await runner.create("auto");

        const context = 'The target "WAN" could not confirm its measured result was stored, and it was the last member of the round';
        const detail = "Validation error (SequelizeValidationError; SQLITE_CONSTRAINT; Validation max on download)";
        assert.deepEqual(consoleError.mock.calls.map(call => call.arguments), [[`${context}: ${detail}`]]);
        const log = await waitFor(async () => {
            const contents = await readFile(path.join(logDir, "error.log"), "utf8").catch(error => {
                if (error.code !== "ENOENT") throw error;

                return "";
            });
            return contents.endsWith(cause.stack.split("\n").at(-1)) && contents;
        }, {timeout: 3000, message: "The original database error stack did not reach the log"});
        assert.ok(log.endsWith(`\n${context}\n${detail}\n${cause.stack}`));
        assert.ok(!log.includes(secret));
    });

    it("does not run the automatic fallback or report an ISP outage when a valid result cannot be inserted", async () => {
        // Text that *would* select the provider rate-limit path, if misrouted.
        refuse("beforeCreate", wan, new Error("Too many requests. Please try again later"));
        assert.equal((await api(server.baseUrl, "/speedtests/run", {method: "POST"})).status, 200);
        assert.equal(await active.waitForActiveRound(10000), true);
        assert.equal(runner.isRunning(), false);
        assert.deepEqual(edges.probes, [{targetId: wan.id, serverId: "91"}]);
        assert.equal(writes.length, 1);
        assert.equal(await server.tests.count(), 0);
        assertNoMemberEvents();
        const {isBackingOff} = await import("../../server/util/rateLimitBackoff.js");
        assert.equal(isBackingOff("ookla"), false);
    });

    it("keeps exactly the original pinned result when its acknowledgement is lost after INSERT", async () => {
        refuse("afterCreate");
        await runner.create("auto");
        const rows = await server.tests.findAll({raw: true});
        assert.deepEqual(edges.probes, [{targetId: wan.id, serverId: "91"}]);
        assert.equal(writes.length, 1);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].serverId, 91);
        assert.equal(rows[0].targetId, wan.id);
        assert.equal(rows[0].download, 100);
        assert.equal(rows[0].error, null);
        assertNoMemberEvents();
    });

    it("continues to the next target and still counts a genuinely failed watched line", async () => {
        const other = await targets.create({name: "Other", provider: "ookla", serverId: "72", alerts: true});
        edges.failingTargets.add(other.id);
        refuse("beforeCreate");
        await runner.create("auto");
        assert.deepEqual(edges.probes, [{targetId: wan.id, serverId: "91"},
            {targetId: other.id, serverId: "72"}, {targetId: other.id, serverId: undefined}]);
        assert.deepEqual(tracked("error").map(event => event.data.targetId), [other.id]);
        assert.deepEqual(tracked("outage").map(event => event.data.targetId), [other.id]);
        assert.deepEqual(tracked("round").map(event => event.data), [{failed: true, failures: 1, members: 2}]);
        const rows = await server.tests.findAll({raw: true});
        assert.equal(rows.length, 1);
        assert.equal(rows[0].targetId, other.id);
        assert.match(rows[0].error, /synthetic provider failure/);
    });

    it("does not turn the same line's previous failure into either another outage or a recovery", async () => {
        await seedTests(server.tests, [{ping: -1, download: -1, upload: -1, time: 0,
            error: "previous provider failure", targetId: wan.id}]);
        refuse("beforeCreate");
        await runner.create("auto");
        assertNoMemberEvents();
    });

    it("does not withhold a healthy round because only a muted target's save was refused", async () => {
        const muted = await seedTarget({name: "Muted", provider: "ookla", alerts: false});
        refuse("beforeCreate", muted);
        await runner.create("auto");
        assert.deepEqual(tracked("round").map(event => event.data), [{failed: false, failures: 0, members: 1}]);
        assert.deepEqual(tracked("error"), []);
    });

    it("still stops the round immediately if the underlying database connection failed", async () => {
        await targets.create({name: "Other", provider: "ookla"});
        refuse("beforeCreate", wan, Object.assign(new Error("write interrupted"), {
            name: "SequelizeDatabaseError", parent: {code: "PROTOCOL_CONNECTION_LOST"}
        }));
        await runner.create("auto");
        assert.deepEqual(edges.probes, [{targetId: wan.id, serverId: "91"}]);
        assertNoMemberEvents();
    });

    it("does not clear a different watched line's existing failure", async () => {
        const other = await targets.create({name: "Other", provider: "ookla", alerts: true});
        await seedTests(server.tests, [{ping: -1, download: -1, upload: -1, time: 0,
            error: "previous provider failure", targetId: other.id}]);
        refuse("beforeCreate");
        await runner.create("custom", wan.id);
        assert.deepEqual(tracked("round").map(event => event.data), [{failed: true, failures: 0, members: 1}]);
        assert.deepEqual(tracked("error"), []);
    });
});
