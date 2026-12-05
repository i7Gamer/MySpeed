import {after, before, it} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let directory, db, model, reset, epoch, session;
const original = process.cwd();
const resetModule = new URL("../../server/util/resetPassword.js", import.meta.url).href;
const dbModule = new URL("../../server/config/database.js", import.meta.url).href;

before(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "myspeed-reset-epoch-"));
    await fs.mkdir(path.join(directory, "data"));
    process.chdir(directory);
    process.env.DB_TYPE = "sqlite";
    delete process.env.PREVIEW_MODE;
    db = (await import(dbModule)).default;
    model = (await import("../../server/models/Config.js")).default;
    reset = await import(resetModule);
    epoch = await import("../../server/util/sessionResetEpoch.js");
    session = await import("../../server/util/session.js");
    await model.sync();
});
after(async () => {
    await db?.close();
    process.chdir(original);
    if (directory) await fs.rm(directory, {recursive: true, force: true});
});

// An ordinary local operator reset: two independent processes, one temporary
// SQLite file, no HTTP listener, integrations, provider or live server.
const separateReset = () => execFileSync(process.execPath, ["--input-type=module", "-e",
    `const {resetPassword} = await import(${JSON.stringify(resetModule)});
     const {default: db} = await import(${JSON.stringify(dbModule)});
     try { console.log(await resetPassword()); } finally { await db.close(); }`
], {cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000}).trim();

it("publishes password clearing and browser-session retirement across independent processes", async () => {
    await model.upsert({key: "password", value: "fixture-configured-value"});
    const first = await epoch.readSessionResetEpoch();
    const token = session.createSession(first);
    assert.equal(await session.hasCurrentSession([token], epoch.readSessionResetEpoch), true);
    assert.equal(separateReset(), reset.RESET_CLEARED);
    const second = await epoch.readSessionResetEpoch();
    assert.notEqual(first, second);
    assert.equal((await model.findByPk("password")).value, "none");
    assert.equal(await session.hasCurrentSession([token], epoch.readSessionResetEpoch), false);

    const next = session.createSession(second);
    assert.equal(await session.hasCurrentSession([next], epoch.readSessionResetEpoch), true);
    assert.equal(separateReset(), reset.RESET_ALREADY_CLEAR);
    assert.notEqual(await epoch.readSessionResetEpoch(), second);
    assert.equal(await session.hasCurrentSession([next], epoch.readSessionResetEpoch), false);
});

it("rolls back both changes if the epoch write fails", async (t) => {
    await model.upsert({key: "password", value: "fixture-before-rollback"});
    const originalEpoch = await epoch.readSessionResetEpoch();
    t.mock.method(model, "upsert", async () => { throw new Error("fixture write unavailable"); });
    await assert.rejects(reset.resetPassword(), /fixture write unavailable/);
    assert.equal((await model.findByPk("password")).value, "fixture-before-rollback");
    assert.equal(await epoch.readSessionResetEpoch(), originalEpoch);
});

it("keeps the private marker out of the public config list and supported update keys", async () => {
    const config = await import("../../server/controller/config.js");
    assert.notEqual(await epoch.readSessionResetEpoch(), null);
    assert.ok(!(await config.listAll()).some(row => row.key === epoch.SESSION_RESET_EPOCH_KEY));
    assert.equal(Object.hasOwn(config.configDefaults, epoch.SESSION_RESET_EPOCH_KEY), false);
});
