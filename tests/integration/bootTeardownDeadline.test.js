import { it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = new URL("../../", import.meta.url);
// The deadline includes listener close. Leave headroom for a busy runner so
// the intentionally stuck job reaches the scheduled-callbacks diagnostic.
const FIXTURE_TIMEOUT_MS = 500;
// Only stops a child that never exits. It also covers loading the server and
// running every migration, so it must not be the deadline that decides.
const CHILD_BACKSTOP_MS = 60_000;

it("fails its isolated process when a scheduled callback cannot finish", async t => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), "myspeed-teardown-deadline-"));
    t.after(() => rm(scratch, {recursive: true, force: true}));
    const fixture = `
        import { bootServer } from "./tests/integration/helpers/boot.js";
        const server = await bootServer({teardownTimeoutMs: ${FIXTURE_TIMEOUT_MS}});
        const timer = await import(new URL("./server/tasks/timer.js", ${JSON.stringify(ROOT.href)}));
        timer.startTimer("0 3 1 1 *", "Etc/UTC");
        const job = timer.currentJob();
        job.running = 1;
        const close = server.db.close.bind(server.db);
        server.db.close = () => {
            process.stderr.write("DATABASE CLOSED EARLY\\n");
            return close();
        };
        await server.close();
    `;
    await assert.rejects(run(process.execPath,
        ["--import", "./tests/helpers/register.mjs", "--input-type=module", "-e", fixture], {
            cwd: fileURLToPath(ROOT),
            env: {...process.env, TMP: scratch, TEMP: scratch, TMPDIR: scratch},
            timeout: CHILD_BACKSTOP_MS
        }), error => {
        assert.equal(error.code, 1, "child must fail on its own deadline rather than the parent's kill");
        assert.match(error.stderr, /MySpeed test teardown.*scheduled callbacks.*running=1/);
        assert.doesNotMatch(error.stderr, /DATABASE CLOSED EARLY/);
        return true;
    });
});
