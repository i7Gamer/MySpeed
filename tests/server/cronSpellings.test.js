import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { isValidCron } from "cron-validator";
import * as timer from "../../server/tasks/timer.js";
import { configDefaults, validateInput } from "../../server/controller/config.js";
import { walkSources } from "../helpers/source.js";

/**
 * The door and the scheduler, asked the same question about a cron.
 *
 * cron-validator's defaults are narrower than either engine behind it. Day
 * names and 7-for-Sunday are standard crontab spellings - they are what
 * crontab.guru prints, and the frequency dialog links to crontab.guru - and
 * node-schedule runs them, the cron-parser the dialog validates with parses
 * them, and the door alone refused them. So the dialog drew a "next test"
 * line, enabled Save, and the PATCH came back 400 naming the expression as
 * invalid, with nothing on screen to suggest what about it was wrong.
 *
 * Every spelling below is asked of all three doors an expression can arrive
 * through, because they are three separate calls and a widening that reaches
 * only one of them is worse than none: a cron the PATCH takes and startTimer
 * then refuses is a schedule silently replaced by the default, and one nextRun
 * refuses is a dashboard that says no test is coming while one is.
 */

// Standard crontab spellings both engines run, refused by cron-validator's
// defaults: a day name in either case, a range and a list of them, a month by
// name, and Sunday written as 7.
const ACCEPTED = ["0 0 * * MON", "5 4 * * sun", "0 0 * * 7", "0 0 * * MON-FRI",
    "0 0 * * mon,wed", "0 0 1 JAN *"];

/**
 * And what stays refused. `99 * * * *` and `0 0 * * 8` are out of range,
 * the two sentences are what somebody types when they have not read the
 * field - all four are pinned as refused by the integration suite too.
 *
 * `@hourly` is the interesting one: both engines take it, and it stays
 * refused all the same. cron-validator has no preset support of any kind and
 * refuses anything under five whitespace-separated fields, so no option pair
 * can reach it - it would need normalising to "0 * * * *" before the door sees
 * it, which is a different change from this one.
 */
const REFUSED = ["99 * * * *", "0 0 * * 8", "every hour please", "every second tuesday", "@hourly"];

describe("the cron spellings the server takes", () => {
    afterEach(() => timer.stopTimer());

    it("takes a day name or a seventh day at the door", async () => {
        for (const expression of ACCEPTED)
            assert.deepEqual(await validateInput("cron", expression), {value: expression},
                `the door refused ${JSON.stringify(expression)}, which the scheduler runs`);
    });

    it("schedules what the door let through", () => {
        for (const expression of ACCEPTED) {
            timer.startTimer(expression);

            assert.notEqual(timer.currentJob(), undefined,
                `${JSON.stringify(expression)} left no schedule at all`);
            assert.equal(timer.nextRun(), timer.currentJob().nextInvocation().toISOString(),
                `the countdown for ${JSON.stringify(expression)} does not match what will fire`);

            timer.stopTimer();
        }
    });

    it("still refuses what it always refused", async () => {
        for (const expression of REFUSED) {
            assert.equal(typeof await validateInput("cron", expression), "string",
                `the door took ${JSON.stringify(expression)}`);
            assert.equal(timer.nextRun(expression), null,
                `the countdown named a moment for ${JSON.stringify(expression)}`);
        }
    });

    /**
     * A valid spelling can still be too long to hand to the scheduler. Its
     * cron-parser 4.x expands every item of a list with no ceiling, so a
     * restore's 50 MB of "*,*,*" exhausted the heap - after it was stored.
     */
    it("takes an expression up to the stored length and nothing past it", async () => {
        const list = "0,".repeat((timer.MAX_CRON_LENGTH - "0 * * * *".length) / 2);
        const longest = `${list}0 * * * *`;
        const tooLong = `${list}00 * * * *`;

        assert.equal(longest.length, timer.MAX_CRON_LENGTH);
        assert.equal(tooLong.length, timer.MAX_CRON_LENGTH + 1);
        for (const expression of [longest, tooLong])
            assert.equal(isValidCron(expression, timer.CRON_OPTIONS), true, "only the length may decide this");

        assert.deepEqual(await validateInput("cron", longest), {value: longest});
        assert.equal(await validateInput("cron", tooLong), "Not a valid cron expression");
    });

    it("falls back to the default for an oversized expression already stored", () => {
        const stored = "0,".repeat(timer.MAX_CRON_LENGTH) + "0 4 1 1 *";
        assert.equal(timer.nextRun(stored), null);

        timer.startTimer(stored);
        const fallback = timer.currentJob()?.nextInvocation().getTime();
        timer.stopTimer();
        timer.startTimer(configDefaults.cron);
        assert.equal(fallback, timer.currentJob().nextInvocation().getTime(),
            "a boot must not hand the scheduler what the door refuses");
    });

    it("refuses a list that merely stringifies to an expression", async () => {
        assert.equal(await validateInput("cron", ["0 * * * *"]), "Not a valid cron expression");
    });

    /**
     * And every door asks through isSchedulable, which carries the options and
     * the length together. Read from the source because the failure this
     * catches is a call site added later that asks cron-validator directly -
     * behaviourally invisible until an operator types a day name, or a restore
     * brings an endless list, into whichever path that one guards.
     */
    it("asks the shared question wherever it asks", () => {
        // Found rather than listed: a hard-coded set of files passes over a
        // door added in another one, which is the whole failure this is for.
        const sources = walkSources("server");
        const using = (pattern) => sources.filter(({source}) => pattern.test(source))
            .map(({path}) => path);

        assert.deepEqual(using(/from ["']cron-validator["']/), ["server/tasks/timer.js"],
            "ask timer.isSchedulable rather than cron-validator");
        assert.deepEqual(using(/\bisSchedulable\(/).sort(), ["server/controller/config.js",
            "server/controller/schedulePreview.js", "server/tasks/timer.js"]);
        const timerSource = sources.find(({path}) => path === "server/tasks/timer.js").source;
        assert.equal(timerSource.match(/\bisValidCron\(/g).length, 1, "only isSchedulable may ask directly");
    });
});
