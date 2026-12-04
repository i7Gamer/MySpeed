/**
 * The two ends of the daily quiet window, as the dialogs handle them.
 *
 * The window is a pair of configuration values rather than one, which makes
 * three things go wrong quietly unless they are handled here: half a window
 * does nothing at all on the server, clearing one end leaves the other looking
 * like part of a setting, and the stored "switched off" sentinel is not a time
 * a time input can be handed.
 *
 * The window test itself lives here too, mirroring server/util/quietHours.js:
 * a dialog that announces the next test has to skip the occurrences the
 * scheduler will, and it cannot ask the scheduler while the operator is still
 * typing. tests/client/quietHoursParity keeps the two copies in step.
 */

/** The sentinel the configuration stores for "no window", as everywhere else. */
export const QUIET_HOURS_OFF = "none";

export const CONFIG_KEYS = {start: "quietHoursStart", end: "quietHoursEnd"};

const TIME_OF_DAY = /^([0-9]{1,2}):([0-9]{2})$/;

const MINUTES_PER_HOUR = 60;

/**
 * How far into the day an instant falls, on the configured zone's clock or on
 * the browser's when none is set.
 *
 * The server judges the window in the `timezone` setting now (upstream #1115,
 * #748), so this has to as well: a dialog previewing the next test on the
 * browser clock would name a different moment from the countdown beside it,
 * which is the disagreement commit 7f684733 already fixed once.
 *
 * Read through Intl rather than by shifting the date, because the browser has no
 * equivalent of the server's offset table - and this is the same `hourCycle:
 * "h23"` server/util/timezone.js formats with, so midnight is 00 in both rather
 * than 24 in one of them.
 *
 * Anything unusable falls back to the browser clock: the sentinel, a zone this
 * browser's data does not carry, and the `undefined` that arrives whenever
 * /api/config withheld the key - which it does for exactly this one.
 */
/**
 * Whether a stored `timezone` is one to read a clock in at all.
 *
 * One home for the question, because two callers ask it: this file, to pick a
 * clock, and FrequencyDialog, to decide whether to hand cron-parser a `tz`. It
 * cannot tell a misspelled zone from a real one - only Intl can, and only by
 * being handed it - so the try/catch below is still the real gate.
 */
export const usableZone = (timezone) =>
    typeof timezone === "string" && timezone !== "" && timezone !== QUIET_HOURS_OFF;

const minutesIntoDay = (date, timezone) => {
    if (usableZone(timezone)) {
        try {
            const [hours, minutes] = new Intl.DateTimeFormat("en-US",
                {timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23"})
                .format(date).split(":").map(Number);

            return hours * MINUTES_PER_HOUR + minutes;
        } catch {
            // Falls through to the browser clock below.
        }
    }

    return date.getHours() * MINUTES_PER_HOUR + date.getMinutes();
};

/**
 * How many scheduled occurrences firstRunOutsideWindow steps over before giving
 * up. Mirrors the server's own limit for the same reason: a window can swallow a
 * long run of them - a minutely cron under an eight-hour window is 480 - and a
 * pair that swallows every one must end the search rather than walk the schedule
 * forever.
 */
const MAX_QUIET_OCCURRENCES = 1500;

/**
 * A stored value as a `<input type="time">` value.
 *
 * The sentinel and anything unparseable both become an empty field: the input
 * would otherwise be handed a string it cannot represent, and browsers differ
 * on whether that shows as blank or as the previous value.
 */
export const storedTimeToInput = (stored) => {
    const match = typeof stored === "string" ? TIME_OF_DAY.exec(stored.trim()) : null;
    if (!match) return "";

    const hours = Number(match[1]);
    const minutes = Number(match[2]);

    if (hours > 23 || minutes > 59) return "";

    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
};

/**
 * What is wrong with the window as it stands, or null.
 *
 * Both ends empty is a window switched off, which is fine. One end is not a
 * window - the server reads it as none - so saving it would report success for
 * a setting that never applies. Two ends on the same minute is a window of no
 * length, which the server also reads as off.
 *
 * @returns "start" | "end" | "same" | null
 */
export const windowProblem = (start, end) => {
    const from = storedTimeToInput(start);
    const until = storedTimeToInput(end);

    if (from === "" && until === "") return null;
    if (from === "") return "start";
    if (until === "") return "end";
    if (from === until) return "same";

    return null;
};

/**
 * The configuration writes that put this window into effect.
 *
 * Always both keys: clearing only the end would leave a start sitting in the
 * configuration, which reads as half a setting to anyone who looks at it later
 * and does nothing at all to the schedule.
 */
export const quietHoursValues = (start, end) => {
    const from = storedTimeToInput(start);
    const until = storedTimeToInput(end);
    const complete = from !== "" && until !== "" && from !== until;

    return {
        [CONFIG_KEYS.start]: complete ? from : QUIET_HOURS_OFF,
        [CONFIG_KEYS.end]: complete ? until : QUIET_HOURS_OFF
    };
};

/**
 * Whether a configuration payload actually carries the window.
 *
 * A refusal or a payload from which the window was withheld must not render
 * as two empty fields, which would say the window is off.
 */
export const carriesWindow = (config) =>
    typeof config?.[CONFIG_KEYS.start] === "string" && typeof config?.[CONFIG_KEYS.end] === "string";

/** One end of the window as minutes into the day, or null. */
const parseTimeOfDay = (value) => {
    const time = storedTimeToInput(value);
    if (time === "") return null;

    const [hours, minutes] = time.split(":").map(Number);

    return hours * MINUTES_PER_HOUR + minutes;
};

/**
 * Whether this instant falls inside the configured window.
 *
 * The client's copy of server/util/quietHours.js, so a dialog can say what the
 * scheduler is going to do without asking it - and it has to agree with the
 * scheduler exactly, which is what tests/client/quietHoursParity is for.
 *
 * Half-open, so "until 08:00" resumes testing at 08:00 rather than a minute
 * later. The wrap-around is the case the feature exists for: "no tests between
 * 23:00 and 08:00" has an end smaller than its start. Two ends on the same
 * minute describe a window of no length, read here - as on the server - as no
 * window at all rather than as one covering the whole day.
 */
export const isQuietHour = (date, start, end, timezone) => {
    const from = parseTimeOfDay(start);
    const until = parseTimeOfDay(end);

    if (from === null || until === null || from === until) return false;

    const now = minutesIntoDay(date, timezone);

    return from < until
        ? now >= from && now < until
        : now >= from || now < until;
};

/**
 * The first occurrence a scheduled test would actually run on, or null.
 *
 * `nextOccurrence` hands back one occurrence per call, so this knows nothing
 * about cron expressions - the caller owns the schedule and this owns the
 * window. Occurrences inside the window are stepped over rather than reported,
 * because the scheduler refuses them: announcing one meant naming a test that
 * was never going to happen, which is the bug commit 7f684733 fixed for the
 * status bar and this fixes for the dialogs.
 */
export const firstRunOutsideWindow = (nextOccurrence, start, end, timezone) => {
    for (let stepped = 0; stepped < MAX_QUIET_OCCURRENCES; stepped++) {
        const occurrence = nextOccurrence();

        if (!isQuietHour(occurrence, start, end, timezone)) return occurrence;
    }

    return null;
};
