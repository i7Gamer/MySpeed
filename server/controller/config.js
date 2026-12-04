import config from '../models/Config.js';
import { Op } from 'sequelize';
import node from '../models/Node.js';
import targetsModel from '../models/Targets.js';
import { listAll as listAllTargets, targetProblem } from './targets.js';
import { legacyTarget } from '../migrations/0013-add-targets.js';
import test from '../models/Speedtests.js';
import recommendations from '../models/Recommendations.js';
import integration from '../models/IntegrationData.js';
import connectionChanges from '../models/ConnectionChanges.js';
import { asDataObject, triggerEvent, withoutSecrets } from './integrations.js';
import { NODE_NAME_LIMIT, nodeNameProblem } from '../util/nodeName.js';
import bcrypt from 'bcryptjs';
import * as timer from '../tasks/timer.js';
import cron from 'cron-validator';
import db, { SQLITE_STORAGE_PATH } from '../config/database.js';
import { toErrorMessage } from '../util/helpers.js';
import fs from 'node:fs';
import path from 'node:path';
import * as interfaces from '../util/loadInterfaces.js';
import { destroyAllSessions } from '../util/session.js';
import { rotateSessionResetEpoch, SESSION_RESET_EPOCH_KEY } from '../util/sessionResetEpoch.js';
import * as pauseController from './pause.js';
import { QUIET_HOURS_OFF, isValidTimeOfDay, parseTimeOfDay } from '../util/quietHours.js';
import { isKnownTimeZone } from '../util/timezone.js';
import { withoutUrlCredentials } from '../util/urlCredentials.js';
import { ALLOWED_PROTOCOLS } from '../util/safeUrl.js';
import * as tokens from './tokens.js';
import { mutateAdminEntities } from '../util/adminMutation.js';
import { advanceAuthPolicy } from '../util/authPolicy.js';
import { isShuttingDown } from '../util/speedtest.js';

// Exported for the scheduler's fallback: an invalid stored cron at boot is
// replaced by this default rather than by a silence with no schedule in it.
export const configDefaults = {
    ping: "25",
    download: "100",
    upload: "50",
    cron: "0 * * * *",
    scheduleOffset: "true",
    password: "none",
    passwordLevel: "none",
    interface: "none",
    retentionDays: "365",
    // The daily window in which no scheduled test runs. Both ends have to be
    // set before it means anything, so both default to the off sentinel.
    quietHoursStart: "none",
    quietHoursEnd: "none",
    // The clock the schedule and the quiet window are judged on. "none" is the
    // host's own, which is what both used unconditionally before this existed -
    // and which is Etc/UTC in the Docker image, however the operator's own
    // evening runs (upstream #1115, #748).
    timezone: "none",
    // Whether a degraded run traces the route to its server - see
    // tasks/hopDiagnostics.js. Off: a trace spawns a tool, and an instance
    // that never asked for the table should not pay for one.
    traceroute: "false"
}

/**
 * The keys that hold a boolean, stored as the strings "true" and "false".
 * Validated together so a new switch cannot arrive with a validation of its
 * own that reads the raw boolean differently - see the scheduleOffset note
 * in validateInput for what that cost.
 */
const BOOLEAN_KEYS = ["scheduleOffset", "traceroute"];

/**
 * The longest history the server will keep, in days.
 *
 * Exported for the parity test rather than for any caller here, the way
 * providers/registry.js exposes the iperf3 bounds: the storage dialog states
 * this ceiling to the operator - in the input's `max` and in the gate that
 * greys Save - and a copy that drifts is a spinner offering a value the save
 * then refuses.
 */
export const MAX_RETENTION_DAYS = 10000;

/**
 * A speed or latency threshold: anything that reads as a number, and nothing
 * that does not.
 *
 * Anchored, for the reason retentionDays states where it does the same thing. A
 * bare negated class - `/[^0-9.]/` - only asks whether every character is a
 * digit or a dot, so "1.2.3", ".." and "." were all numbers to it.
 *
 * What that cost was quiet rather than loud. No server code reads these three
 * keys, so the value was stored behind a 200 and handed to the client, where
 * `Number("1.2.3")` is NaN and getIconBySpeed answers `blue` for a threshold it
 * cannot read - the colour this interface uses for a figure nobody measured, so
 * every speed on the page reads as ungraded and nothing on screen names the
 * value that did it. "." was worse: the ping branch below splits on the dot, so
 * what reached the column was the empty string.
 *
 * Wide on purpose either side of the dot. ".5" and "1." are 0.5 and 1, the old
 * check took both, and an instance can be holding one now - and importConfig
 * runs every stored key back through here and abandons the whole restore on the
 * first refusal, naming no key. Refusing a value that was legal when it was
 * saved would take the nodes and the integrations down with a threshold.
 *
 * The dot lives inside the optional group rather than beside it, and that is
 * not a matter of taste. Written `[0-9]+\.?[0-9]*`, the two digit runs sit on
 * either side of something optional, so a run of digits that fails at the end
 * can be divided between them in as many ways as it is long - and the engine
 * tries every one before giving up. Doubling the input quadruples the work.
 * importConfig is handed its body at a 50mb limit and puts every stored key
 * through here, so one restore carrying a long enough threshold blocks the
 * event loop for as long as it takes.
 *
 * Behind the password, and it matters anyway: an operator restoring a backup
 * they were given is the ordinary way to hold a value nobody typed, the two
 * write routes are reachable from a session as well as a header, and a
 * single-threaded server stalled by one request is stalled for every caller.
 * (Not from a demo, where previewReadOnly refuses the method, and not from a
 * passwordless instance on a routable address, where handleUnconfigured
 * requires the setup token.)
 *
 * Requiring the dot leaves the two runs unable to trade characters; the values
 * accepted are exactly the same, which the table in thresholdInput.test.js is
 * what says.
 */
const THRESHOLD_NUMBER = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

/**
 * The three keys that rule is for, named once because importConfig treats them
 * apart from every other value it restores - see the fallback there.
 */
const THRESHOLD_KEYS = ["ping", "download", "upload"];

/**
 * Keys a restore may write the default for rather than refusing the whole file.
 *
 * The thresholds are here because a stored "1.2.3" was legal when it was saved
 * and cannot be kept now. The test for membership: a value this instance
 * cannot act on, whose default is a working state rather than a guess. A cron
 * it cannot parse is not on the list and must not be - the default schedule is
 * a different schedule, and restoring one would be restoring a different
 * instance. (libreUrl once sat here for the same reason; it lives on the
 * target rows now, which the import judges separately.)
 */
const RESTORABLE_AS_DEFAULT = [...THRESHOLD_KEYS];

/**
 * Stored values that are URLs an operator may have put a credential in.
 *
 * Empty since the libre backend URL moved onto its target row - the same
 * stripping now happens in exportConfig's targets section and the targets
 * routes. Kept, with its two readers below, because the next credential-shaped
 * config value belongs here and the machinery should not need rebuilding.
 */
const CREDENTIAL_BEARING_KEYS = [];

// What the announcement says instead of a password. A sentinel for the
// consumer, not a value: nothing is meant to read it back.
const PROTECTED = "protected";

/**
 * What a `configUpdated` event is allowed to carry for a key.
 *
 * The event goes out to whatever address the operator configured - the webhook
 * and discord modules deliver it, over plain http on a LAN as often as not - so
 * it is a second way every stored value leaves the instance, and it redacted
 * exactly one key. libreUrl went out verbatim, credential and all: the same
 * address the export has stripped since it learned a URL can carry userinfo,
 * and the same one GET /api/config already withholds from a reader who is not
 * the operator.
 *
 * Decided from the list the export reads rather than from a second list beside
 * it. Two would drift the first time a key was added to one of them, which is
 * how this half came to be left behind in the first place.
 */
export const announcedValue = (key, value) => {
    if (key === "password") return PROTECTED;

    return CREDENTIAL_BEARING_KEYS.includes(key) ? withoutUrlCredentials(value) : value;
};

// The value stored when no password is configured. It is a sentinel, not a
// password: password.js waves every request through when it sees this.
export const NO_PASSWORD = "none";

const PASSWORD_HASH_ROUNDS = 10;

/**
 * The floor a chosen password has to clear before it is hashed and stored.
 *
 * This guards the admin credential of an instance that may face the open
 * internet, where the failed-attempt throttle only slows a dictionary down.
 * One rule per entry, so the refusal can say which rule was broken instead of
 * reciting the whole policy at someone who missed one character class.
 *
 * Only a *newly chosen* password passes through here: a restored backup
 * carries the bcrypt hash verbatim, so existing installs keep working.
 */
const PASSWORD_MIN_LENGTH = 8;

const PASSWORD_RULES = [
    {
        broken: (value) => value.length < PASSWORD_MIN_LENGTH,
        message: `The password must be at least ${PASSWORD_MIN_LENGTH} characters long`
    },
    {
        broken: (value) => !/[a-z]/.test(value) || !/[A-Z]/.test(value),
        message: "The password must contain both lower and upper case letters"
    },
    {
        broken: (value) => !/[0-9]/.test(value) && !/[^A-Za-z0-9]/.test(value),
        message: "The password must contain a number or a special character"
    }
];

/** The first rule a candidate breaks, or null when it passes. Exported for tests. */
export const passwordPolicyProblem = (value) =>
    PASSWORD_RULES.find((rule) => rule.broken(value))?.message ?? null;

/**
 * A stored password is either the no-password sentinel or a bcrypt hash.
 *
 * An import writes the value straight into the column password.js compares
 * against, and bcrypt never matches a malformed hash - so a hand-edited backup
 * carrying a plaintext password would lock the owner out of their own instance
 * with no way back short of editing the database.
 */
const BCRYPT_HASH = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/;

/**
 * The cost a restored hash may name.
 *
 * Well-formed is not the same as usable: the two digits are a power of two, so
 * a backup somebody else prepared can carry a hash at 31 whose every comparison
 * runs for days on the one thread - the owner locked out and any stranger's
 * guess a denial of service, from a file that looks exactly like a backup.
 *
 * The floor is bcrypt's own; below it nothing can match. The ceiling is four
 * times the work of what this instance writes, which leaves room for a hash
 * made by another tool without leaving room for one made to hurt.
 */
const MIN_RESTORED_HASH_ROUNDS = 4;
const MAX_RESTORED_HASH_ROUNDS = PASSWORD_HASH_ROUNDS + 2;

const isUsableHash = (value) => {
    const cost = Number(BCRYPT_HASH.exec(value)?.[1]);

    return cost >= MIN_RESTORED_HASH_ROUNDS && cost <= MAX_RESTORED_HASH_ROUNDS;
};

const isStoredPassword = (value) => value === NO_PASSWORD || isUsableHash(String(value ?? ""));

// Tables importConfig replaces wholesale, mapped to the payload key carrying them.
const IMPORTED_TABLES = [
    {key: "nodes", model: node},
    {key: "integrations", model: integration},
    {key: "recommendations", model: recommendations}
];

/**
 * The problem with a node row a restore is about to write, or null.
 *
 * A target row goes through targetProblem before anything is touched; a node
 * row went through nothing at all - bulk-inserted as the file wrote it. A
 * password holding CR or LF reached http.request's own header check with
 * nothing between, and threw synchronously on every proxied request under
 * that node. writePasswordHeaders now keeps such a value out of a live
 * header, but the row itself would still be stored and re-exported unless
 * the import refuses it outright - the same way a bad target already is.
 */
const nodeProblem = (row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return "A node row must be an object";

    if (typeof row.url !== "string") return "A node's url must be a string";

    let parsed;
    try {
        parsed = new URL(row.url);
    } catch {
        return "A node's url must be a URL";
    }

    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return "A node's url must be http or https";

    // The three text columns of a node row are one type - see nodeName.js -
    // and the name was the only one held to it: a url or a password past it
    // raised ER_DATA_TOO_LONG inside the restore, refusing the whole backup
    // with nothing naming the row.
    if (row.url.length > NODE_NAME_LIMIT) return `A node's url must be ${NODE_NAME_LIMIT} characters or fewer`;

    // Absent is legitimate - the model defaults it - but present and the
    // wrong shape, or longer than the column, is a hand-edited or corrupted
    // file. The same judge the routes use, so the limit has one home.
    if (row.name !== undefined) {
        const nameProblem = nodeNameProblem(row.name);
        if (nameProblem !== null) return nameProblem;
    }

    // null is legitimate too: the column is nullable and an unprotected node
    // exports it that way. Present and not null is where the shape matters.
    if (row.password !== undefined && row.password !== null) {
        if (typeof row.password !== "string") return "A node's password must be a string";

        // Exactly the characters that reach http.request unguarded through the
        // raw `password` header: CR and LF included, which is what made every
        // proxied request under the node answer 500 rather than carry the
        // password at all.
        // eslint-disable-next-line no-control-regex
        if (/[\x00-\x1F\x7F]/.test(row.password))
            return "A node's password must not contain a control character";

        if (row.password.length > NODE_NAME_LIMIT)
            return `A node's password must be ${NODE_NAME_LIMIT} characters or fewer`;
    }

    return null;
};

/**
 * The problem with a recommendation row a restore is about to write, or null.
 *
 * The three figures are DOUBLE NOT NULL and nothing more: sqlite stores
 * whatever a hand-edited file put there and the grading reads it back as a
 * number it is not, while MySQL refuses the row and the whole restore with
 * it, unnamed. The other two tables were judged before the transaction; this
 * one was bulk-inserted as written.
 */
const RECOMMENDATION_FIGURES = ["ping", "download", "upload"];

export const recommendationProblem = (row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return "A recommendation row must be an object";

    for (const figure of RECOMMENDATION_FIGURES) {
        const value = row[figure];
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
            return `A recommendation's ${figure} must be a non-negative number`;
    }

    return null;
};

// `transaction` is optional so factoryReset can clear the table and re-seed it
// as one unit. Without it, a failure between the two left the instance with no
// configuration at all, which every reader treats as neither the stored value
// nor the default.
export const insertDefaults = async (transaction = undefined) => {
    let insert = [];
    for (let key in configDefaults) {
        if (key !== "interface" && !(await config.findOne({where: {key: key}, transaction})))
            insert.push({key: key, value: configDefaults[key]});

        if (key === "interface") {
            const ips = Object.keys(interfaces.interfaces);
            let ip = ips.length > 0 ? ips[0] : "none";

            if (!(await config.findOne({where: {key: key}, transaction})))
                insert.push({key: key, value: ip});
        }
    }

    await config.bulkCreate(insert, {validate: true, transaction});
}

export const listAll = () => config.findAll({where: {key: {[Op.ne]: SESSION_RESET_EPOCH_KEY}}});

export const getValue = async (key) => {
    return (await config.findByPk(key))?.value;
}

const QUIET_KEYS = ["timezone", "quietHoursStart", "quietHoursEnd"];
const SCHEDULE_KEYS = [...QUIET_KEYS, "cron"];

// A single read cannot straddle a commit and combine the wrong zone/window.
export const readScheduleConfig = async (transaction) => Object.fromEntries(
    (await config.findAll({where: {key: SCHEDULE_KEYS}, raw: true, transaction}))
        .map(({key, value}) => [key, value]));

// Both public scheduling writes call this while they own mutateAdminEntities.
// Keep the writes, coherent read and synchronous application in that turn:
// no newer config update can install its timer first and then be overwritten.
const writeAndApplySchedule = async (changes) => {
    const {cron, timezone, changed} = await db.transaction(async transaction => {
        const stored = await readScheduleConfig(transaction);
        if (SCHEDULE_KEYS.some(key => stored[key] === undefined))
            throw new Error("Cannot update schedule: schedule settings are missing");
        const changed = Object.keys(changes).filter(key => stored[key] !== changes[key]);
        for (const key of changed)
            await config.update({value: changes[key]}, {where: {key}, transaction});
        return {...stored, ...changes, changed};
    });
    const scheduleApplied = timer.reconcileRestoredTimer(cron, timezone);
    for (const key of changed) announceConfigChange(key, changes[key]);
    return {updated: true, scheduleApplied};
};

export const saveQuietHours = (input) => mutateAdminEntities(async () => {
    const changes = {};
    for (const key of QUIET_KEYS) {
        if (typeof input?.[key] !== "string") return {error: `Provide ${key} as text`};
        const validated = await validateInput(key, input[key]);
        if (typeof validated === "string") return {error: validated};
        changes[key] = validated.value;
    }
    const {quietHoursStart: start, quietHoursEnd: end} = changes;
    if ((start === QUIET_HOURS_OFF) !== (end === QUIET_HOURS_OFF)
        || (start !== QUIET_HOURS_OFF && parseTimeOfDay(start) === parseTimeOfDay(end))) {
        return {error: "Set both ends of the quiet-hours window to different times, or turn both off"};
    }

    // The old job survives any refused database write. A post-commit scheduler
    // refusal is a separate outcome; don't report a saved window as rejected.
    return writeAndApplySchedule(changes);
});

// Legacy single-key clients still save one value. Their resulting re-arm is
// owned by the same queue as a quiet-hours save or configuration restore.
export const patchValue = async (key, value) => key === "cron" || key === "timezone"
    ? mutateAdminEntities(() => writeAndApplySchedule({[key]: value}))
    : {updated: Boolean(await updateValue(key, value))};

export const updateValue = (key, newValue) => {
    const write = () => writeValue(key, newValue);
    // A security write cannot join an import/reset transaction accidentally and
    // revoke credentials or advance policy for a transaction that rolls back.
    return key === "password" || key === "passwordLevel" || SCHEDULE_KEYS.includes(key)
        ? mutateAdminEntities(write) : write();
};

const writeValue = async (key, newValue) => {
    if ((await getValue(key)) === undefined) return undefined;

    /*
     * The write first, then the two things that describe it.
     *
     * Both used to run ahead of it. A write the database refuses - a locked
     * sqlite file, a MySQL connection dropped between the read above and the
     * write below - had already told every subscribed webhook that the value
     * changed, and for a password change had already logged the operator out of
     * an instance whose password was never altered. The caller then gets a 500
     * for an operation whose side effects have all happened.
     *
     * This is the ordering d499ad30 fixed in controller/recommendations.js,
     * which explains it at the call site there too.
     */
    const result = await config.update({value: newValue}, {where: {key: key}});

    // Changing or clearing the password takes access back, and a session left
    // alive would quietly undo that: the browser holding it would keep working
    // against a password that no longer exists.
    if (key === "password") destroyAllSessions();
    if (key === "passwordLevel") advanceAuthPolicy();

    announceConfigChange(key, newValue);
    return result;
}

const announceConfigChange = (key, newValue) => {
    // Not awaited - an integration is allowed to be slow, and a caller waiting
    // on a config save should not wait on a webhook - but its rejection is
    // caught rather than dropped. triggerEvent already contains a failing
    // module; this covers a failure of the dispatch itself, which floated free
    // to the process-level unhandledRejection hook.
    triggerEvent("configUpdated", {key: key, value: announcedValue(key, newValue)})
        .catch((error) => console.error(`Could not announce the change to '${key}': ${toErrorMessage(error)}`));
}

/**
 * How much disk one sqlite database actually occupies.
 *
 * The driver runs in WAL mode, so everything written since the last checkpoint
 * lives in the `-wal` sidecar rather than in the database file - an instance
 * with 336 tests stat'd as 4 KB while holding 264 KB, which made the figure
 * wrong essentially always. `-shm` is the index into that log and is counted
 * for the same reason.
 *
 * A file that is not there yet contributes nothing: a fresh install has no
 * database until the first write, and the dialog asking how much space is used
 * must not be the thing that fails on it.
 */
const SQLITE_SIDECARS = ["-wal", "-shm"];

const fileBytes = (file) => {
    try {
        return fs.statSync(file).size;
    } catch {
        return 0;
    }
};

export const sqliteBytes = (databasePath) =>
    [databasePath, ...SQLITE_SIDECARS.map((suffix) => databasePath + suffix)]
        .reduce((total, file) => total + fileBytes(file), 0);

export const getUsedStorage = async () => {
    let size = 0;

    if (process.env.DB_TYPE === "mysql") {
        // Base tables only: information_schema lists views beside them, and a
        // view's data_length is NULL - one anywhere in the schema (a DBA's
        // reporting view is enough) fed the sum a NaN and the dialog was
        // answered {size: null}.
        const sizes = await db.query("SELECT table_name AS `Table`, ROUND((data_length + index_length), 2) AS `size` FROM information_schema.TABLES WHERE table_schema = ? AND TABLE_TYPE = 'BASE TABLE';", {
            replacements: [process.env.DB_NAME],
            type: db.QueryTypes.SELECT
        });
        for (let i = 0; i < sizes.length; i++) {
            // Guarded as well as filtered: a figure one row cannot contribute
            // must not poison what the others already said.
            const bytes = parseFloat(sizes[i].size);
            if (Number.isFinite(bytes)) size += bytes;
        }
    } else {
        // The path the database is actually opened with, rather than a second
        // derivation of it. Resolved against the working directory because the
        // exported value is relative, exactly as sequelize receives it.
        size = sqliteBytes(path.resolve(process.cwd(), SQLITE_STORAGE_PATH));
    }

    return {size, testCount: await test.count()};
}

export const validateInput = async (key, value) => {
    if (!value?.toString()) return "You need to provide the new value";

    if (THRESHOLD_KEYS.includes(key) && !THRESHOLD_NUMBER.test(value.toString()))
        return "You need to provide a number in order to change this";

    if (key === "passwordLevel" && !["none", "read"].includes(value))
        return "You need to provide either none or read-access";

    // "none" is the stored sentinel for "no password configured". Letting it
    // through as a chosen password stored the literal string, which
    // password.js reads as "unprotected" - the instance was left open while
    // the API answered "successfully updated".
    if (key === "password") {
        // Checked before the policy, not stringified into it. The policy ran
        // against value.toString() while the hash was taken of the raw value,
        // so anything whose string form happened to satisfy the rules reached
        // bcrypt - and bcryptjs refuses a non-string outright. `{"value": {}}`
        // stringifies to "[object Object]": fifteen characters, both cases, a
        // special character, every rule cleared. The throw left the controller
        // instead of earning the 400 every other malformed key gets.
        if (typeof value !== "string")
            return "The password has to be text";

        if (value === NO_PASSWORD)
            return "This password cannot be used. Use the remove button to clear the password instead";

        const problem = passwordPolicyProblem(value);
        if (problem) return problem;

        value = await bcrypt.hash(value, PASSWORD_HASH_ROUNDS);
    }

    // The scheduler's own options rather than this door's own idea of them -
    // see CRON_OPTIONS in tasks/timer.js. Asked with the defaults, this refused
    // "0 0 * * MON" and the other standard crontab spellings both engines
    // behind it run, so the frequency dialog drew a next-test line for an
    // expression the save then rejected as invalid.
    if (key === "cron" && !cron.isValidCron(value.toString(), timer.CRON_OPTIONS))
        return "Not a valid cron expression";

    if ((key === "quietHoursStart" || key === "quietHoursEnd") && !isValidTimeOfDay(value.toString()))
        return "You need to provide a time of day as HH:MM, or none to switch the quiet hours off";

    /*
     * Refused at the door rather than stored and ignored.
     *
     * zoneFromName falls back to the host clock for a name it cannot use, which
     * is the right answer for a row that is already there - but taking one here
     * would report a saved timezone that never applies, behind a 200. That is
     * exactly the fault the optimal values had before 1.3.5, and it is the
     * quietest kind: the setting reads back as it was typed and changes nothing.
     *
     * Checked before toString(), because an object stringifies to something
     * isKnownTimeZone would merely reject with a less useful message - and a
     * non-string is a different mistake from a misspelled zone.
     */
    if (key === "timezone") {
        if (typeof value !== "string")
            return "You need to provide an IANA time zone name, or none to use the host's clock";

        if (value !== QUIET_HOURS_OFF && !isKnownTimeZone(value))
            return `'${value}' is not a time zone this system knows. Use a name such as Europe/Berlin, `
                + `or none to use the host's clock`;
    }

    // Compared as a string, and then *stored* as one. A boolean true is the
    // obvious thing for anyone driving the API to send, and it used to be
    // rejected with "provide either true or false" - which is what they had
    // sent. Accepting it without this normalisation was worse than the
    // rejection though: the raw boolean reached a STRING column and came back
    // as sqlite's rendering of a bound boolean, the text "1.0", which no reader
    // compares equal to "true". The offset silently stayed off behind a 200,
    // and every later config export carried a value that fails validation on
    // the way back in, so the whole restore was refused.
    if (BOOLEAN_KEYS.includes(key)) {
        if (!["true", "false"].includes(value?.toString()))
            return "You need to provide either true or false";

        value = value.toString();
    }

    if (key === "interface" && !Object.keys(interfaces.interfaces).includes(value))
        return "The provided interface does not exist";

    if (key === "retentionDays") {
        // Anchored: a bare [^0-9-] character check also passed "5-3", which
        // parseInt then quietly read as 5.
        if (!/^-?[0-9]+$/.test(value.toString()))
            return "You need to provide a number in order to change this";

        const num = parseInt(value);

        if (num <= 0) {
            value = "0";
        } else if (num > MAX_RETENTION_DAYS) {
            return `Retention must be ${MAX_RETENTION_DAYS} days or less (use 0 for unlimited)`;
        } else {
            value = num.toString();
        }
    }

    // Object.hasOwn, not a lookup: configDefaults["toString"] answers with
    // Object.prototype's, so a prototype name walked past this check and died
    // as a 500 in the update instead of the 400 an unknown key earns.
    if (!Object.hasOwn(configDefaults, key))
        return "The provided key does not exist";

    if (process.env.PREVIEW_MODE === "true" && (key === "password" || key === "passwordLevel"))
        return "You can't change the password in preview mode";

    return {value: value};
}

/** Clears the password. The only way back to the unprotected sentinel. */
export const clearPassword = async () => await updateValue("password", NO_PASSWORD);

/**
 * The whole configuration as a downloadable backup.
 *
 * Credentials are left out unless the caller explicitly asks for them. The
 * export used to hand back node passwords and every integration token in clear,
 * which turned a config.json - a file people attach to bug reports and sync to
 * cloud backups - into a dump of every downstream service's secrets. A restore
 * from a redacted export brings back the nodes and integrations themselves; only
 * their credentials have to be re-entered.
 */
export const exportConfig = async ({includeSecrets = false} = {}) => {
    let obj = {};
    obj.config = {};

    let configValues = await listAll();
    for (let i = 0; i < configValues.length; i++) {
        // `interface` is this host's own network adapter. It does not transfer
        // to another machine, and validateInput would reject the unknown name
        // and fail the whole import.
        if (configValues[i].key === "interface") continue;

        // The admin password hash is a credential like any other: left out of a
        // redacted export, carried by a full one. Without it a restore brought
        // the instance back unprotected, which is the one difference from the
        // original state nobody would think to check.
        if (configValues[i].key === "password" && !includeSecrets) continue;

        const value = !includeSecrets && CREDENTIAL_BEARING_KEYS.includes(configValues[i].key)
            ? withoutUrlCredentials(configValues[i].value)
            : configValues[i].value;

        obj.config[configValues[i].key] = value;
    }

    // The node's password column, and the credential a node URL is allowed to
    // carry in its userinfo - `http://admin:hunter2@node.lan` is a working
    // address that http.request honours, so nulling the column alone left the
    // real credential in a file stamped secretsRedacted.
    const nodeRows = await node.findAll();
    obj.nodes = includeSecrets ? nodeRows
        : nodeRows.map((row) => ({...row, password: null, url: withoutUrlCredentials(row.url)}));

    obj.recommendations = await recommendations.findAll();

    // The targets, with the one credential-shaped column treated the way a
    // node URL is: a libre endpoint is a URL and a URL is allowed userinfo,
    // so a redacted export strips it rather than shipping it verbatim.
    const targetRows = (await listAllTargets()).map((row) => ({...row,
        ostSkipCertificateVerification: row.ostSkipCertificateVerification === true
            || row.ostSkipCertificateVerification === 1
    }));
    obj.targets = includeSecrets ? targetRows
        : targetRows.map((row) => ({...row,
            endpoint: row.endpoint === null ? null : withoutUrlCredentials(row.endpoint)}));

    // `data` as an object on both branches. withoutSecrets parses it on its
    // way through, but a full export handed the rows on as read - and under
    // the raw mapping sqlite reads a JSON column back as the string it stored,
    // so a full sqlite backup carried every integration's data double-encoded
    // while a redacted one, or one from MySQL, carried an object. The import
    // reads either, so nothing was lost; the file just did not match itself.
    const integrationRows = (await integration.findAll()).map((row) => ({...row, data: asDataObject(row.data)}));
    obj.integrations = includeSecrets ? integrationRows : withoutSecrets(integrationRows);

    // Only beside the other secrets. A digest is not the token, but a file
    // that can be written back is a file that hands the run endpoint to
    // whoever holds it - and the redacted export is the one that gets
    // attached to bug reports. Absent rather than empty when redacted, so a
    // restore of that file leaves the table alone (see importConfig).
    if (includeSecrets) obj.tokens = await tokens.exportRows();

    // Stated in the file itself, so nobody restores a redacted backup and is
    // left guessing why their notifications stopped.
    obj.secretsRedacted = !includeSecrets;

    return obj;
}

/**
 * Every export carries all three tables, so an absent key means a truncated or
 * hand-edited file rather than "this table is empty" - and reading it as the
 * latter would delete the very rows the import was meant to restore.
 */
const asRows = (value) => Array.isArray(value) ? value : null;

/**
 * The most rows a restored table may carry.
 *
 * These three are small by their nature - the nodes an operator added, one row
 * per configured notifier, and the computed optimal values - and nothing
 * bounded them. The import body is parsed at a 50mb limit, so
 * `{"ping":1,"download":1,"upload":1}` at 34 bytes packs about 1.5 million
 * recommendations into a single request, written at 9-13us each with the event
 * loop held for the whole of it.
 *
 * Planted `integrations` rows outlast the request as well: triggerEvent loops
 * over every active one and awaits an outbound call for each, and the minute
 * job fires that loop for ever. One request would leave a permanent outbound
 * flood behind it.
 *
 * A ceiling rather than the chunking the history import takes, because these
 * two imports want opposite things. That one is allowed to land partly - its
 * counts say so - and this one must not: the whole reason for the transaction
 * here is that the tables are emptied first, and a payload that fails partway
 * used to take every node and integration with it. So the size is settled
 * before anything is touched, and 10 000 is orders of magnitude past any real
 * instance while still refusing the abuse.
 */
const MAX_IMPORTED_ROWS = 10000;

// Keep candidate predicates comfortably below SQLite's traditional parameter
// limit, and deduplicate in SQL so repeated history never expands the result.
const TARGET_HISTORY_CHUNK_ROWS = 500;

/**
 * What a refused import answers with when no single value is to blame - a
 * payload that is not a backup, or a write the database turned down.
 *
 * An object rather than a boolean, because the useful half of a refusal is
 * *which* key it was: the import abandons everything on the first value it
 * cannot read, so an operator was left holding a file that would not go back
 * and sixteen stored values to bisect by hand.
 */
const REFUSED = {ok: false};

/**
 * Replaces the stored configuration with an exported one.
 *
 * The whole payload is checked before a single row is touched, and the
 * replacement runs in one transaction. Previously the three tables were
 * emptied first and validated afterwards, so a payload missing so much as the
 * `nodes` key destroyed every node, integration and recommendation with no way
 * back - there is no soft delete and nothing else holds a copy.
 */
export const importConfig = (obj) => mutateAdminEntities(async () => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return REFUSED;

    const rows = {};
    for (const {key} of IMPORTED_TABLES) {
        const value = asRows(obj[key]);
        if (value === null) return REFUSED;

        // Named, because "too long" is a thing an operator can act on, and
        // settled here - before the deletes, like every other check in this
        // function.
        if (value.length > MAX_IMPORTED_ROWS) return {ok: false, key};

        rows[key] = value;
    }

    // Judged before anything is touched, the way the targets below are: a bad
    // node row is refused whole rather than let through to be bulk-inserted
    // as written.
    if (rows.nodes.some((row) => nodeProblem(row) !== null)) return {ok: false, key: "nodes"};
    if (rows.recommendations.some((row) => recommendationProblem(row) !== null))
        return {ok: false, key: "recommendations"};

    if (rows.integrations.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry)
        || typeof entry.name !== "string" || entry.name.trim() === ""))
        return {ok: false, key: "integrations"};

    try {
        rows.integrations = rows.integrations.map((entry) => ({
            ...entry,
            // A current export carries `data` as an object already; only older
            // exports store it as a JSON string.
            data: typeof entry?.data === "string" ? JSON.parse(entry.data) : entry?.data
        }));
    } catch {
        return {ok: false, key: "integrations"};
    }

    /*
     * The targets: from the file's own section, or folded out of the four
     * legacy keys an export from before targets existed carries in its
     * config block. Every row is judged before anything is touched, the way
     * the config values are, and by the same judgement the API applies - a
     * backup must not be a way past targetProblem.
     *
     * What must not restore is silence. A file that carries neither the
     * section nor the legacy `provider` key says nothing about targets at
     * all - a truncated or hand-edited backup, not an older one, because
     * every pre-target export carries the key even as the "none" of an
     * instance that never chose - and emptying the table on its behalf is
     * the exact failure the docstring above recounts for the nodes key. The
     * "none" file restores none, faithfully; the silent file is refused by
     * name.
     */
    // Optional, unlike the three tables above: every backup written before
    // tokens existed names none, and so does every redacted one - and
    // restoring either must not delete the automation set up since. Judged
    // whole before anything is touched, the way the node rows are.
    let tokenRows = null;

    if (obj.tokens !== undefined) {
        const value = asRows(obj.tokens);
        if (value === null || value.length > tokens.MAX_TOKENS) return {ok: false, key: "tokens"};

        tokenRows = value.map(tokens.importableToken);
        if (tokenRows.includes(null)) return {ok: false, key: "tokens"};
        // Two rows with one digest: the table's unique index refuses the
        // second, and a refusal found while writing is a restore that half
        // happened. Judged here, with the rest of the file.
        if (new Set(tokenRows.map((row) => row.digest)).size !== tokenRows.length) return {ok: false, key: "tokens"};
    }

    let targetRows;

    if (obj.targets === undefined) {
        if (!Object.hasOwn(obj.config ?? {}, "provider")) return {ok: false, key: "targets"};

        // A backend URL an older version accepted but the current validator
        // cannot read takes the thresholds' trade: the endpoint is dropped -
        // "choose a server automatically" - rather than the whole restore
        // refused over an address the CLI could never have fetched. A fold
        // that still cannot be read restores no target at all; the file's own
        // targets section gets no such grace, because its rows were validated
        // when they were written.
        const folded = legacyTarget(obj.config ?? {});

        targetRows = [];
        if (folded !== null) {
            if (targetProblem(folded) !== null) folded.endpoint = null;
            if (targetProblem(folded) === null) targetRows.push(folded);
        }
    } else {
        // Present but unreadable is a malformed file, not an older one - the
        // same refusal the nodes key earns for the same shape.
        targetRows = asRows(obj.targets);
        if (targetRows === null) return {ok: false, key: "targets"};
    }

    if (targetRows.length > MAX_IMPORTED_ROWS) return {ok: false, key: "targets"};
    const normalizedTargets = [];
    for (const row of targetRows) {
        if (!row || typeof row !== "object" || Array.isArray(row)) return {ok: false, key: "targets"};

        const value = row.ostSkipCertificateVerification;
        if (![undefined, false, true, 0, 1].includes(value)) return {ok: false, key: "targets"};
        normalizedTargets.push({...row,
            ostSkipCertificateVerification: value === true || value === 1});
    }
    targetRows = normalizedTargets;
    if (targetRows.some((row) => targetProblem(row) !== null)) return {ok: false, key: "targets"};

    /*
     * Which file ids may survive. An id names the right rows only on the
     * instance that assigned it: kept blindly, a cross-instance restore hands
     * the local history to whichever restored target inherits each number -
     * every row the old target measured is then returned, graded and exported
     * as the new one's, with nothing anywhere saying an attribution changed.
     *
     * An id is this row's own only when a live target already wears it under
     * the same name; anything else is contested, and stripped when local
     * history actually stands under it. Both halves matter: the placeholder
     * the welcome dialog forces onto a fresh reinstall wears the file's first
     * id with not one row to its name, and replacing it - id and all - is the
     * recovery this flow exists for; while an id with years of local rows
     * filed under it is an attribution, and handing it to a different name
     * re-files them silently.
     *
     * "Anything else" includes an id no live target holds at all, which is
     * not the same as an id nothing was ever filed under: a delete keeps the
     * rows it measured, so the number goes free while the attribution stays
     * behind. Judged by the live targets alone, a foreign row carrying that
     * number inherited every one of those rows. No rule can tell a
     * same-instance recovery from a stranger's file there, because an orphaned
     * row stores a number and no name, so the strip is the safe half: an
     * honest orphan rather than a silent re-attribution.
     *
     * But the name is asked first, at whatever id it is worn. Judged by the
     * file's number alone, the row a strip had just moved to a fresh id was
     * contested all over again on the next restore: the same backup applied
     * three times marched one target through three ids, orphaning a fresh
     * history at every step - and an operator retrying a restore that looked
     * wrong made it worse each time. The name is the identity a history backup
     * files its rows under anyway (importedTargetId), so a live target already
     * wearing this row's name is this row, and restoring onto it is what makes
     * a repeated restore land where the last one did.
     *
     * Two things follow from that, and both are meant. A pre-1.4 backup, whose
     * fold carries no id and the same "Ookla" or "LibreSpeed" name migration
     * 0013 gave the live row, lands on that row and keeps its history instead
     * of orphaning all of it. And a *stranger's* file naming a line "WAN"
     * lands on the local "WAN" and its rows - which is the same trade this
     * flow already made whenever the ids happened to line up, and the same
     * answer a history restored beside it would reach through byName. The
     * strip's honest-orphan rule stands where it was written to: for an id no
     * live name claims at all.
     *
     * The stripped case takes a fresh id, and the rows that pointed at the old
     * number keep pointing at a target that no longer exists - which the
     * interface already shows honestly as an orphan. A hand-edited id that is
     * not a number takes a fresh one too, rather than aborting the transaction
     * as an unnamed refusal.
     */

    /*
     * No two rows may name the same id, which would abort the transaction as
     * an unnamed refusal.
     *
     * Judged on the file as it was written, ahead of everything below: a file
     * whose own rows collide is hand-edited, and the settling below would
     * quietly renumber one of them and hide that. A shared *name* is a
     * different matter and is restored - see the merge warning further down.
     */
    const fileIds = targetRows.map((row) => row.id).filter((id) => Number.isInteger(id));
    if (new Set(fileIds).size !== fileIds.length) return {ok: false, key: "targets"};

    const occupiedIds = new Set();
    for (let offset = 0; offset < fileIds.length; offset += TARGET_HISTORY_CHUNK_ROWS) {
        const candidates = fileIds.slice(offset, offset + TARGET_HISTORY_CHUNK_ROWS);
        const candidateIds = new Set(candidates);
        const history = await test.findAll({
            attributes: ["targetId"], group: ["targetId"], raw: true,
            where: {targetId: {[Op.in]: candidates}}
        });
        for (const {targetId} of history) {
            if (targetId === null) continue;
            const id = typeof targetId === "number" || (typeof targetId === "string" && targetId.trim() !== "")
                ? Number(targetId) : NaN;
            if (!Number.isSafeInteger(id) || !candidateIds.has(id))
                throw new Error("Unreadable historical target ID during restore");
            occupiedIds.add(id);
        }
    }

    const live = await listAllTargets();
    const liveNames = new Map(live.map((row) => [row.id, String(row.name).trim()]));

    // Where this instance already files each name. The first writer wins a
    // shared one, which is the answer importedTargetId gives it too.
    const liveIdsByName = new Map();
    for (const row of live) {
        const name = String(row.name).trim();
        if (!liveIdsByName.has(name)) liveIdsByName.set(name, row.id);
    }

    // Which id a row is restored onto, or undefined for a fresh one. Ids
    // already handed out in this pass are not offered twice: two file rows of
    // one name would otherwise both land on the one live row wearing it, and a
    // pair of identical ids aborts the whole restore as an unnamed refusal.
    const taken = new Set();

    // Only the ids a row lost to standing local history, because that is what
    // the first warning below describes. A row renumbered for any other
    // reason - its name settled it onto a different id, or an earlier row's
    // name claimed the id it names - moved no history and gets the second
    // warning, which says so.
    const stripped = new Set();

    const restoredId = async (row) => {
        const name = String(row.name).trim();
        const own = Number.isInteger(row.id) ? row.id : undefined;

        const settled = liveNames.get(own) === name ? own : liveIdsByName.get(name);
        if (settled !== undefined && !taken.has(settled)) return settled;

        if (own === undefined || taken.has(own)) return undefined;

        // No live name claims it, so the id is this file's word against the
        // local history filed under it.
        if (!occupiedIds.has(own)) return own;

        stripped.add(own);

        return undefined;
    };

    const restoredIds = [];
    for (const row of targetRows) {
        const id = await restoredId(row);
        if (id !== undefined) taken.add(id);
        restoredIds.push(id);
    }

    // The other renumber beside the strip, counted apart because it is a
    // different situation: no history is involved, the name simply decides
    // the id here and the file's numbers were re-fitted around the names this
    // instance already holds. Both are counted now and *said* after the
    // transaction commits - see reportIdChanges - because warned here they
    // described ids a refused restore never wrote.
    const renumbered = targetRows.filter((row, index) => Number.isInteger(row.id)
        && restoredIds[index] !== row.id && !stripped.has(row.id)).length;

    // Said out loud, because it is the one thing a restore changes that the
    // file does not describe: the operator asked for these numbers and is
    // getting others - and in the stripped case the rows under the old ones
    // stay where they are.
    const reportIdChanges = () => {
        if (stripped.size > 0)
            console.warn(`Restored ${stripped.size} target(s) under new ids: the history already filed `
                + "under the ids the file names belongs to targets this instance measured with. "
                + "Those rows keep their old attribution and are shown as having no target.");

        if (renumbered > 0)
            console.warn(`Restored ${renumbered} target(s) under different ids than the file names: `
                + "a target's name decides its id here, and the file's numbers were re-fitted "
                + "around the names this instance already holds. The history keeps its attribution.");

        // Initialised between here and the call, which is after the commit -
        // the shared-name paragraph below the settling says why it is said at
        // all.
        if (sharesName)
            console.warn("Restored targets share a name. A history restored onto them files every row "
                + "of a shared name under the first of them - rename one before restoring the history "
                + "to keep the two apart.");
    };

    targetRows = targetRows.map((row, index) => ({
        // The id survives a same-instance restore so the history's targetId
        // column keeps pointing at the right rows; a legacy fold has none and
        // takes the next free one.
        id: restoredIds[index],
        name: row.name.trim(),
        provider: row.provider,
        serverId: row.serverId ?? null,
        endpoint: row.endpoint ?? null,
        ostSkipCertificateVerification: row.ostSkipCertificateVerification,
        enabled: Boolean(row.enabled ?? true),
        alerts: Boolean(row.alerts ?? true),
        optimalPing: row.optimalPing ?? null,
        optimalDownload: row.optimalDownload ?? null,
        optimalUpload: row.optimalUpload ?? null,
        // Null here is "inherit the shipped default" and not "unmeasured", so
        // a file written before these columns existed restores as it always
        // measured. Dropping them instead would be silent: the restore reports
        // the same counts and the target quietly measures at the defaults.
        iperfDuration: row.iperfDuration ?? null,
        iperfStreams: row.iperfStreams ?? null,
        // The mode is a flag rather than an inheritance, so a file written
        // before it existed restores as TCP - which is what it was measuring.
        iperfUdp: Boolean(row.iperfUdp),
        iperfBitrate: row.iperfBitrate ?? null,
        // Null is "this target has no baseline", which is what a file written
        // before the column existed was describing. Dropping it instead would
        // be silent: the restore reports the same counts and the target the
        // operator had watching its own median quietly stops.
        baselinePercent: row.baselinePercent ?? null,
        sortOrder: Number.isInteger(row.sortOrder) ? row.sortOrder : index,
        created: typeof row.created === "string" ? row.created : new Date().toISOString()
    }));

    /*
     * A shared *name* is restored rather than refused, unlike a shared id. The
     * door on the routes is what stops a pair being made; a file carrying one
     * can only have come from an instance that already holds it - every
     * install from before that door, and every instance the welcome wizard's
     * second Done built a twin on - and refusing the file there refuses that
     * operator their own backup, nodes, integrations and settings included,
     * at the moment they most need it. The restore already has an answer for
     * the shape: importedTargetId keeps the first writer for a shared name,
     * which importedTarget.test.js pins as the deliberate fallback. Said out
     * loud, because the merge is lossy and silence about it is what made it
     * worth refusing in the first place.
     */
    // Noted here, said with the id warnings once the restore commits: advice
    // about targets a rollback never restored is advice about nothing.
    const trimmedNames = targetRows.map((row) => row.name);
    const sharesName = new Set(trimmedNames).size !== trimmedNames.length;

    // Rows keeping an id go first: an auto-assigned id is always past the
    // highest one already written, so it cannot collide with an explicit id
    // still to come - the other order can.
    targetRows = [...targetRows].sort((a, b) => (a.id === undefined) - (b.id === undefined));

    const updates = [];
    for (const key in obj.config ?? {}) {
        // hasOwn for the same reason as validateInput: a hand-edited backup
        // carrying "toString" or "__proto__" must be skipped, not written.
        if (!Object.hasOwn(configDefaults, key)) continue;

        // Restored verbatim. The exported value is already a bcrypt hash, and
        // validateInput would hash it a second time - the restored instance
        // would accept no password at all. A redacted export carries no
        // password key, so this simply leaves the current one alone.
        if (key === "password") {
            if (!isStoredPassword(obj.config[key])) return {ok: false, key};
            updates.push({key, value: obj.config[key]});
            continue;
        }

        // What is skipped for a default is the *validation*, not the write.
        // Several defaults are sentinels validateInput deliberately refuses as
        // user input - `provider: "none"` means "not chosen yet" - so a
        // round-tripped export could not carry them back through it.
        //
        // Skipping the write as well made a restore a no-op for exactly the
        // settings an operator most needs put back, while still answering 200:
        // restoring a year of retention onto an instance pruning weekly left it
        // pruning weekly, and restoring open access onto one locked to
        // read-only left it locked.
        if (obj.config[key] === configDefaults[key]) {
            updates.push({key, value: configDefaults[key]});
            continue;
        }

        const validated = await validateInput(key, obj.config[key]);

        if (typeof validated === "string") {
            /*
             * A threshold that can no longer be read takes the default rather
             * than the whole restore.
             *
             * These three were guarded by a negated character class until this
             * check was anchored - "is every character a digit or a dot" - so
             * "1.2.3", ".." and a lone "." were all stored behind a 200 by an
             * older version. Every backup carrying one would otherwise be
             * refused here in full, and the refusal names no key: the nodes,
             * the integrations and the recorded history are all left behind by
             * a display preference no server code even reads.
             *
             * The same trade this rule already makes for ".5" and "1." - a
             * value that was legal when it was saved must not take a restore
             * down with it - except that these cannot be kept as they are,
             * because Number() cannot read them and a threshold it cannot read
             * greys every speed on the dashboard. So the restore completes and
             * the unreadable preference is the one thing that does not survive
             * it, which is the direction with something left to fix afterwards.
             *
             * Only the keys on that list - the three thresholds and the
             * librespeed URL, which arrived by the same route. Anything else
             * refused here is a value the server acts on, and guessing at one of
             * those would restore an instance that is not the one that was
             * backed up. RESTORABLE_AS_DEFAULT says what earns a place.
             */
            if (!RESTORABLE_AS_DEFAULT.includes(key)) return {ok: false, key};

            updates.push({key, value: configDefaults[key]});
            continue;
        }

        updates.push({key, value: validated.value});
    }

    const restoresSchedule = updates.some(({key}) => key === "cron" || key === "timezone");
    let restoredSchedule;
    try {
        restoredSchedule = await db.transaction(async (transaction) => {
            for (const {key, value} of updates)
                await config.update({value}, {where: {key}, transaction});

            for (const {model} of IMPORTED_TABLES)
                await model.destroy({where: {}, transaction});

            for (const {key, model} of IMPORTED_TABLES)
                await model.bulkCreate(rows[key], {transaction});

            await targetsModel.destroy({where: {}, transaction});
            if (targetRows.length > 0) await targetsModel.bulkCreate(targetRows, {transaction});

            if (tokenRows !== null) await tokens.replaceAll(tokenRows, transaction);

            if (restoresSchedule) {
                // Read the actual written pair in one query, including the
                // setting a partial backup left alone. If the read fails,
                // the restore rolls back with no schedule side effects.
                const pair = await config.findAll({attributes: ["key", "value"],
                    where: {key: ["cron", "timezone"]}, raw: true, transaction});
                return Object.fromEntries(pair.map(({key, value}) => [key, value]));
            }
        });
    } catch {
        return REFUSED;
    }

    // Only about a restore that happened: computed above, said here, so a
    // refused transaction does not leave two log lines about ids it never
    // wrote.
    reportIdChanges();

    // Restoring a backup is usually the remediation, so a session issued
    // against the password it replaced must not outlive it. password.js honours
    // a valid session before it ever reads the stored hash, so the old holder
    // would otherwise keep full access for the rest of its seven days - past
    // the point where the old password itself correctly stops working.
    if (updates.some((update) => update.key === "password")) destroyAllSessions();
    if (updates.some((update) => update.key === "passwordLevel")) advanceAuthPolicy();

    // A successful row commit and an armed schedule are distinct outcomes.
    // Apply synchronously from the snapshot while the restore still owns
    // the mutation, and do not re-arm after shutdown has stopped the timer.
    if (restoredSchedule && (isShuttingDown() || !timer.reconcileRestoredTimer(
        restoredSchedule.cron ?? configDefaults.cron,
        restoredSchedule.timezone ?? configDefaults.timezone))) {
        return {ok: false, committed: true, scheduleApplied: false};
    }

    return {ok: true};
});

export const factoryReset = () => mutateAdminEntities(async () => {
    // Cleared and re-seeded rather than updated key by key. The loop read
    // configDefaults[key] for every key the table happened to hold, so a key
    // left behind by an older version - or one written by hand - resolved to
    // undefined and was written into a NOT NULL column. That threw from the
    // middle of the reset, leaving the configuration half-default and skipping
    // everything below, including the session revocation. It also never
    // restored a default whose row was missing altogether.
    //
    // Every table in one transaction: an unwrapped destroy commits on its own,
    // so a failure in the re-seed would leave the config table empty - which is
    // worse than the half-default state this replaced, because "no row" is not
    // a value any reader has a fallback for. The other three tables used to be
    // cleared afterwards, each on its own commit, and a failure among them left
    // a configuration that says "factory fresh" beside nodes still polling and
    // integrations still firing - behind a 500 that invites retrying a reset
    // that half-happened.
    await db.transaction(async (transaction) => {
        await config.destroy({where: {}, transaction});
        await insertDefaults(transaction);
        // Never return to the missing (pre-first-reset) epoch and revive old
        // tokens held by another server process using the same database.
        await rotateSessionResetEpoch(transaction);
        await node.destroy({where: {}, transaction});
        await recommendations.destroy({where: {}, transaction});
        await integration.destroy({where: {}, transaction});
        await targetsModel.destroy({where: {}, transaction});
        // The log of address changes: identity, which a reset ends too.
        await connectionChanges.destroy({where: {}, transaction});
        // And every API token: a reset that revokes every session and drops
        // the password while a leaked token still starts tests - on an
        // instance that no longer even asks for a password - is not a reset.
        await tokens.replaceAll([], transaction);
    });

    // The reset put the password back to the unprotected sentinel without going
    // through updateValue, which is the only place that revoked sessions.
    // After the commit, never inside it: thrown out of the transaction the old
    // password still stands, and logging everyone out of an instance that did
    // not reset revokes access it still guards.
    destroyAllSessions();
    advanceAuthPolicy();

    // pauseController's state is a module variable the transaction above never
    // touches, so a paused instance came out of "factory fresh" still paused -
    // every scheduled run silently skipped behind a page that claimed a clean
    // slate. updateState(false) also clears any timer a timed pause left
    // pending, the way a manual resume already does.
    pauseController.updateState(false);

    timer.stopTimer();
    timer.startTimer(configDefaults.cron, configDefaults.timezone);

    // Caught, like every other fire-and-forget in this file: requestInterfaces
    // awaits config reads and writes, and the reset has just emptied and
    // re-seeded the config table in a transaction - a locked sqlite file or a
    // dropped connection is exactly the moment. Uncaught it reached the
    // process-level unhandledRejection hook and was logged as a bare server
    // fault, after DELETE /storage/config had already answered 200.
    interfaces.requestInterfaces().catch((error) =>
        console.error(`Could not refresh the interfaces after a reset: ${toErrorMessage(error)}`));

    return true;
});
