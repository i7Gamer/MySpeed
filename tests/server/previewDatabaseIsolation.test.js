import assert from "node:assert/strict";
import {after, it} from "node:test";
const keys = ["PREVIEW_MODE", "DB_TYPE", "DB_NAME", "DB_PASS", "DB_USER"];
const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
after(() => { for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
}});
const load = (n) => import(`../../server/config/database.js?preview-fixture=${n}`);
it("rejects MySQL in public preview before it reads any connection settings", async () => {
    process.env.PREVIEW_MODE = "true";
    process.env.DB_TYPE = "mysql";
    delete process.env.DB_NAME;
    delete process.env.DB_PASS;
    delete process.env.DB_USER;
    await assert.rejects(load("preview-mysql"), /PREVIEW_MODE.*SQLite/);
});
it("keeps the preview and ordinary SQLite files separate", async () => {
    process.env.DB_TYPE = "sqlite";
    for (const [preview, expected] of [["true", "data/storage_preview.db"], ["false", "data/storage.db"]]) {
        process.env.PREVIEW_MODE = preview;
        const {default: db} = await load(`sqlite-${preview}`);
        try {
            assert.equal(db.getDialect(), "sqlite");
            assert.equal(db.options.storage, expected);
        } finally { await db.close(); }
    }
});
it("retains normal MySQL credential validation outside preview, without connecting", async () => {
    process.env.PREVIEW_MODE = "false";
    process.env.DB_TYPE = "mysql";
    delete process.env.DB_NAME;
    await assert.rejects(load("normal-mysql"), /Missing database environment variables/);
});
