// Percentage of the configured optimum at which a measurement stops counting
// as good, then as acceptable. Latency is inverted: there, higher is worse.
export const SPEED_GOOD = 75;
const SPEED_FAIR = 30;
const LATENCY_BAD = 180;
export const LATENCY_FAIR = 130;

// Exported beside storedFigure below: the sentinel and the reader that
// recognises it are one contract, and a component comparing against a private
// -1 is how the card and the pane came to disagree about the same row.
export const FAILED_TEST = -1;

// Number("") and Number(null) are both 0, which would read as a genuine
// measurement of zero rather than as an absent one.
const isMissing = (value) => value === null || value === undefined || value === "";

// One decimal: enough to tell 0.4% from 4% without implying the precision of a
// figure built on a few dozen tests.
const RATE_DECIMALS = 1;
const PERCENT = 100;

/**
 * How much latency the line gains once it is saturated, and what that is worth
 * as a grade.
 *
 * This is the figure that explains a call breaking up while something uploads,
 * and it is invisible in the three numbers MySpeed has always shown - a
 * connection can be fast both ways and still unusable during a transfer.
 *
 * Graded on the worse of the two directions rather than an average: a line that
 * is clean downstream and badly buffered upstream is a badly buffered line, and
 * averaging the two hides exactly the asymmetry that is most common.
 *
 * The thresholds are the ones the established bufferbloat tests use, in
 * milliseconds of added latency.
 */
const BUFFERBLOAT_GRADES = [
    {upTo: 5, grade: "A+"},
    {upTo: 30, grade: "A"},
    {upTo: 60, grade: "B"},
    {upTo: 200, grade: "C"},
    {upTo: 400, grade: "D"}
];

const WORST_GRADE = "F";

// Two, and not the one decimal every latency is *shown* at: this figure is not
// only shown. The server works the same quantity out across a range to average
// it, and tests/server/loadedLatencyAgreement.test.js pins the two to the same
// arithmetic - so the precision cannot be changed on one side alone. Rounding
// it to one decimal here would also move the grade boundaries, which are read
// as "under 5 ms" rather than as "under whatever 5 rounds from".
const INCREASE_DECIMALS = 2;

/**
 * What changed about the connection itself between two tests, or null if
 * nothing did.
 *
 * A step in the numbers reads as the line degrading, and often it is not: a
 * reassigned lease, a failover, a swapped router. Both values are absent on
 * providers that do not report them and on rows recorded before they were
 * captured - and an absent value is not a change, it is a silence.
 */
/**
 * The nearest earlier test that says which connection it ran on.
 *
 * Not simply the row before: that one may carry no identity at all - every test
 * recorded before these columns existed, and every test from a provider that
 * does not report them - and comparing against it would report "no change"
 * across exactly the gap a change hides in.
 *
 * The list is newest first, so earlier in time is later in the array.
 */
export function previousConnection(tests, index) {
    if (!Array.isArray(tests)) return null;

    for (let i = index + 1; i < tests.length; i++)
        if (tests[i]?.isp || tests[i]?.externalIp) return tests[i];

    return null;
}

// Compare the complete IPv6 address, preserving a case-sensitive interface
// scope. Mirrored in connectionChange.js; addressEquivalence.test.js checks both paths.
const comparableAddress = (value) => {
    if (typeof value !== "string" || !value.includes(":")
        || !/^[0-9a-f:.]+(?:%[0-9a-z.:-]+)?$/i.test(value)) return value;
    const [address, ...scope] = value.split("%");
    try {
        return new URL(`http://[${address}]/`).hostname + (scope.length ? `%${scope.join("%")}` : "");
    } catch {
        return value;
    }
};

export function connectionChange(test, previous) {
    if (!test || !previous) return null;

    const differs = (key) => {
        const now = test[key];
        const before = previous[key];
        if (!now || !before) return false;

        // Alternating between a line's IPv4 and IPv6 addresses is not a
        // reassignment, matching the server's connection-change family gate.
        if (key === "externalIp" && typeof now === "string" && typeof before === "string"
            && now.includes(":") !== before.includes(":")) return false;

        return key === "externalIp" ? comparableAddress(now) !== comparableAddress(before) : now !== before;
    };

    const change = {isp: differs("isp"), externalIp: differs("externalIp")};

    return change.isp || change.externalIp ? change : null;
}

/**
 * Where a loss rate and a jitter figure stop being good, then acceptable.
 *
 * Both are read against what a voice or video call needs, which is the first
 * thing either one breaks: a percent of loss is audible, and jitter past a
 * couple of dozen milliseconds is what a jitter buffer runs out of room for.
 * Throughput has the configured optimum to be measured against; these two have
 * no setting anywhere, so the thresholds live here.
 */
const PACKET_LOSS_GOOD = 1;
const PACKET_LOSS_FAIR = 2.5;

const JITTER_GOOD = 5;
const JITTER_FAIR = 20;

// Tighter than the jitter above, because it measures a different thing: jitter
// is the spread within one test, this is the spread between them. A line whose
// latency wanders by five milliseconds from one hour to the next is not the
// steady one that five milliseconds of jitter describes - it is one whose route
// or load keeps changing underneath it.
const PING_DEVIATION_GOOD = 2;
const PING_DEVIATION_FAIR = 10;

// Blue for anything that is not a measurement: a range in which nothing
// reported the figure has no colour to earn, and red would say the line is bad
// when nothing was measured at all. Read through readableFigure, because the
// labels beside these chips print the stored column raw - a loss of "0.5"
// from a legacy-restored history rendered its figure beside the blue
// nothing-was-measured colour.
const gradeBelow = (value, good, fair) => {
    const figure = readableFigure(value);
    if (figure === null) return "blue";
    if (figure < good) return "green";
    if (figure < fair) return "orange";

    return "red";
};

export const packetLossColour = (value) => gradeBelow(value, PACKET_LOSS_GOOD, PACKET_LOSS_FAIR);

export const jitterColour = (value) => gradeBelow(value, JITTER_GOOD, JITTER_FAIR);

/**
 * How far apart two tests' pings were, as a colour.
 *
 * The stability card used to print this figure in a fixed orange - the value
 * never entered into it - so "±0 ms", the best reading there is, was shown in
 * the warning colour, among four rows whose colours really are verdicts.
 */
export const pingDeviationColour = (value) =>
    gradeBelow(value, PING_DEVIATION_GOOD, PING_DEVIATION_FAIR);

/**
 * Whether a figure was measured at all.
 *
 * A packet loss of zero is a measurement, and the best one there is - hiding it
 * behind a truthiness check hides exactly the result worth showing. Only null
 * and undefined mean the provider never looked, which is the common case: Ookla
 * is the only one that reports a loss, and rows recorded before the column
 * existed carry none either.
 *
 * Shared because the row and the panel it opens have to agree about it. They
 * each had their own copy, one line long, and a blank figure in one view beside
 * a "0%" in the other is a bug nobody would think to look for.
 */
export const isMeasured = (value) => value !== null && value !== undefined;

// Where a consistency score stops being good, then acceptable. Unlike the two
// above this one reads upwards: it is a percentage of steadiness, so more is
// better.
const CONSISTENCY_GOOD = 90;
const CONSISTENCY_FAIR = 70;

/**
 * How steady a metric was, as a colour.
 *
 * Neutral when there is no score rather than red: a range in which every test
 * failed has no consistency to report, and the worst possible colour is as
 * wrong an answer as the best one - it says the line is unstable when nothing
 * was measured.
 *
 * Read through readableFigure, like gradeBelow above: gated on typeof while
 * its printers moved to the shared reader, a text-spelled score from a
 * proxied history printed "85.5%" beside the blue nothing-was-measured
 * colour - shown and denied at once. gradeForIncrease below keeps its typeof
 * gate for a narrower reason: it is never handed a stored column -
 * latencyIncrease computes its operand, bufferbloat() refuses unreadable
 * inputs before it, and the range panel hands it the server's computed
 * average and the trend dots' per-point increases, coerced at the card's
 * boundary through readableFigure because a proxied older node's payload
 * can spell either as text - so nothing reaches this gate unread, and the
 * strict gate is what notices a producer changing shape.
 */
export const consistencyColour = (value) => {
    const figure = readableFigure(value);
    if (figure === null) return "blue";
    if (figure >= CONSISTENCY_GOOD) return "green";
    if (figure >= CONSISTENCY_FAIR) return "orange";

    return "red";
};

/**
 * The colour a grade is shown in. Kept beside the thresholds so the two cannot
 * drift into disagreeing about what counts as a good line.
 *
 * Blue for the absence of a grade, the way every other grader here answers for
 * a figure nobody measured - see gradeBelow. "F" is what a bad line earns, and
 * red for a provider that reported no loaded latency would say the same thing
 * about it.
 */
export function bufferbloatColour(grade) {
    if (grade === null || grade === undefined) return "blue";
    if (grade === "A+" || grade === "A") return "green";
    if (grade === "B" || grade === "C") return "orange";

    return "red";
}

// How many grades the trend shows. Ten is enough to see a change without the
// row becoming a chart.
export const TREND_LENGTH = 10;

/**
 * The bufferbloat grades of the most recent measured tests, oldest first.
 *
 * A single grade says what the line did on the last test; the trend is where a
 * regression shows. Takes the list the API returns - newest first - keeps the
 * newest TREND_LENGTH tests that measured anything, and reverses them so time
 * reads left to right.
 */
export function bufferbloatTrend(tests) {
    if (!Array.isArray(tests)) return [];

    return tests
        .map((test) => {
            const graded = bufferbloat(test);
            return graded ? {...graded, created: test.created} : null;
        })
        .filter(Boolean)
        .slice(0, TREND_LENGTH)
        .reverse();
}

/**
 * The grade a quantity of added latency earns, from the one table.
 *
 * Separate from bufferbloat() because the figure does not always come from a
 * single test: the consistency panel grades the average across a whole range,
 * and it has to mean the same thing there as it does on one result.
 *
 * Null for anything that is not a measurement. A range in which nothing
 * measured loaded latency has no grade to give, and "A+" would be the most
 * flattering possible lie about it.
 */
export function gradeForIncrease(increase) {
    if (typeof increase !== "number" || !Number.isFinite(increase) || increase < 0) return null;

    return BUFFERBLOAT_GRADES.find((entry) => increase < entry.upTo)?.grade ?? WORST_GRADE;
}

/**
 * A stored column as the number it spells, or null - negatives included.
 *
 * The client half of the server's metricValue, which this bundle cannot
 * import: a numeric string is read rather than refused, because a history
 * imported before the columns were validated can hold "42" where a number
 * belongs. The placeholder -1 is deliberately kept, because recognising it is
 * the caller's job - isFailedTest below has to see a failure in either
 * spelling, and a reader that refused negatives would hide exactly the value
 * it needs.
 *
 * Number()'s latitude is accepted knowingly: "1e3" reads as 1000 and "0x10"
 * as 16, exactly as they do through the server's copy - the two are pinned to
 * the same fixtures, and a value that reads on one side must read on the
 * other.
 *
 * Exported for the formatters and the placeholder readers outside this file,
 * so a component never spells the judgement for itself again.
 */
export const storedFigure = (value) => {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;

    // Only a string, and only one that is entirely a number: Number("") is 0,
    // so a bare cast would read an empty column as a measurement of nought.
    if (typeof value !== "string" || value.trim() === "") return null;

    const figure = Number(value);

    return Number.isFinite(figure) ? figure : null;
};

/**
 * A stored column as a non-negative number, or null.
 *
 * The refusal of negatives layered over storedFigure, exactly as the server's
 * usableFigure layers over metricValue: junk, the empty string, non-finite
 * values and the negative failure placeholders are no readings. This is the
 * reader for every figure that is *used* - graded, compared, subtracted -
 * and tests/server/loadedLatencyAgreement.test.js pins it to the server's.
 *
 * Exported for the detail pane's target math (details.js), so the one row
 * cannot earn a bufferbloat grade while its target bar refuses the same
 * spelling.
 */
export const readableFigure = (value) => {
    const figure = storedFigure(value);

    return figure === null || figure < 0 ? null : figure;
};

// The sentinel a successful run stores when nobody measured the latency: the
// server's UNMEASURED_LATENCY, which this bundle cannot import.
// tests/client/latencyMeasuredParity.test.js holds the two readers together.
const UNMEASURED_LATENCY = 0;

/**
 * A stored ping that was measured, as the figure - or null.
 *
 * The client's mirror of the server's measuredPing. readableFigure refuses the
 * placeholders; this also refuses the fabricated zero, which no connection
 * produces - a real sub-millisecond line stores the decimals it measured. The
 * comparison stays exact for that reason: widened to "under a millisecond" it
 * would discard every fibre and LAN reading along with the fabrication.
 *
 * Every place a single row's ping is printed or graded reads through this, so
 * the result card, the detail sentence and the node card cannot print "0 ms"
 * in green for a run that measured nothing.
 */
export const measuredLatency = (value) => {
    const figure = readableFigure(value);

    return figure === UNMEASURED_LATENCY ? null : figure;
};

/**
 * How much latency one transfer added, which is what the grades are read
 * against.
 *
 * Under the idle ping is measurement noise rather than an improvement, so it
 * floors at zero. Null for anything that is not a pair of measurements: a failed
 * run stores -1 in both columns, and a provider that measured no loaded latency
 * stores nothing at all.
 *
 * Lifted out of bufferbloat() because the detail pane grades each direction on
 * its own. A line can be clean downstream and badly buffered upstream - the
 * usual asymmetry - and the single grade beside those two figures is
 * deliberately the worse of them, so it cannot say which one is which. One
 * expression for the quantity, so a per-direction icon and the grade it sits
 * under cannot be computed differently.
 *
 * server/util/statistics.js works the same quantity out across a range, and
 * tests/server/loadedLatencyAgreement.test.js pins the two to each other.
 */
export function latencyIncrease(loaded, ping) {
    const loadedFigure = readableFigure(loaded);
    // A fabricated idle ping is no baseline: subtracted as a real 0 ms the
    // whole loaded latency reads as *added* latency - an F grade for a line
    // that was fine. The server's loadedIncrease skips the same zero, and
    // loadedLatencyAgreement.test.js holds the two together.
    const pingFigure = measuredLatency(ping);
    if (loadedFigure === null || pingFigure === null) return null;

    return Math.max(0, parseFloat((loadedFigure - pingFigure).toFixed(INCREASE_DECIMALS)));
}

export function bufferbloat(test) {
    if (!test || isFailedTest(test)) return null;

    const {ping, downloadLatency, uploadLatency} = test;

    // Negative rejected as well as absent: a failed test stores -1 in its
    // columns, and a latency of minus one millisecond is not a reading to grade.
    //
    // Both directions, before the worse of them is taken: Math.max(null, 5) is
    // 5, so a single unmeasured direction would otherwise be graded as though
    // the other one were the whole story. The ping is guarded in
    // latencyIncrease, through the same reading.
    const download = readableFigure(downloadLatency);
    const upload = readableFigure(uploadLatency);
    if (download === null || upload === null) return null;

    const increase = latencyIncrease(Math.max(download, upload), ping);
    if (increase === null) return null;

    return {increase, grade: gradeForIncrease(increase)};
}

/**
 * The share of tests in a range that failed, as a percentage.
 *
 * Null when nothing was measured - 0/0 is NaN, and "no tests" must not be
 * presented as "nothing failed".
 *
 * Both operands are counted, never stored. The server answers `total` with
 * the length of the rows it was handed and `failed` with that length minus
 * the successes it filtered out of the same array (buildStatistics in
 * server/util/statistics.js), so neither can arrive as text or below zero,
 * and the node proxy forwards another instance's copy of that same
 * arithmetic verbatim (proxyRequest in server/controller/node.js). So the
 * Number.isFinite gate is kept for gradeForIncrease's reason rather than
 * the measurement readers': strict on a computed operand is how a producer
 * that changed shape gets noticed instead of coerced. The pins in testUtil
 * hold that contract, the text spelling included.
 */
export function failureRate(total, failed) {
    return shareOf(failed, total);
}

/**
 * A part of a whole as a percentage at the precision every rate on the page is
 * stated at - the failure rate above, and the share of tests that met their
 * target on the enlarged overview. Null for a whole of nothing and for anything
 * that is not a count, for failureRate's reasons.
 */
export function shareOf(part, whole) {
    if (!Number.isFinite(whole) || !Number.isFinite(part)) return null;
    if (whole <= 0 || part < 0) return null;

    return parseFloat(((part / whole) * PERCENT).toFixed(RATE_DECIMALS));
}

/**
 * Whether a stored test is the record of a failure rather than a measurement.
 *
 * The error message is the primary signal, but the -1 placeholders are checked
 * too: a failure that could not be described still must not be presented as a
 * reading of minus one.
 *
 * An empty error string is not one: it carries no message, and with real
 * measurements beside it the readings are what decide. The measurements are the
 * ground truth here, and inferring a failure from the absence of information
 * would throw three of them away.
 *
 * The server answers this question in server/util/testOutcome.js, and the two
 * are pinned to the same fixtures by tests/server/failedTestAgreement.test.js -
 * neither side can import the other, and four copies of this judgement had
 * already drifted apart once.
 *
 * The placeholders are recognised by value, not by type, mirroring the
 * server's isPlaceholder: a legacy-restored history can hold "-1" as text,
 * and compared with === that row rendered as a successful test delivering
 * minus one megabit - the one placeholder reader the coercion sweep missed.
 */
export function isFailedTest(test) {
    if (!test) return false;
    if (test.error) return true;

    const placeholder = (value) => storedFigure(value) === FAILED_TEST;

    return placeholder(test.ping) && placeholder(test.download) && placeholder(test.upload);
}

/**
 * Whether a value reads as one of the three speed or latency thresholds.
 *
 * Beside getIconBySpeed because that is what breaks without it: the function
 * below divides by this value, and `Number("1.2.3")` is NaN, so a threshold
 * that is not a number takes every speed on the dashboard to "blue" - the
 * colour for a figure nobody measured - with nothing on screen naming the value
 * that did it.
 *
 * Anchored, which is the whole of the rule. `/[^0-9.]/` asks whether every
 * character is a digit or a dot, and "1.2.3", ".." and "." all pass that while
 * being no number at all.
 *
 * Wide on purpose either side of the dot: ".5" and "1." are 0.5 and 1, and the
 * check this replaced took both, so an instance can be holding one now.
 *
 * The dot lives inside the optional group rather than beside it. Written
 * `[0-9]+\.?[0-9]*`, the two digit runs sit on either side of something
 * optional, so a run of digits that fails at the end can be divided between them
 * in as many ways as it is long and the engine tries every one - quadratic in
 * the length of the value. Only the server's copy is reachable with an input
 * worth that, but the two are one rule and drift is what this file's history is
 * about. The values accepted are unchanged.
 *
 * The server asks the same question in server/controller/config.js, and the two
 * are pinned to the same table by tests/client/thresholdInput.test.js - neither
 * side can import the other, and this copy is the one that was left behind when
 * the server's was anchored.
 */
const THRESHOLD_NUMBER = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

export const isThresholdNumber = (value) =>
    value !== null && value !== undefined && THRESHOLD_NUMBER.test(value.toString());

export function getIconBySpeed(current, optional, higherIsBetter) {
    // storedFigure, so the text spelling of the placeholder is the failure it
    // is: compared by identity it fell through to the ratio below, where
    // Number("-1") is a finite negative - a failed ping graded green.
    if (storedFigure(current) === FAILED_TEST) return "error";
    if (isMissing(current) || isMissing(optional)) return "blue";

    const speed = Math.floor((Number(current) / Number(optional)) * 100);

    // Nothing has been measured yet. On a fresh install `current` is the "N/A"
    // placeholder, which makes this NaN - and NaN fails every comparison below,
    // so download and upload fell through to "red". The dashboard reported a bad
    // connection before a single test had run.
    if (!Number.isFinite(speed)) return "blue";

    if (higherIsBetter) {
        if (speed >= SPEED_GOOD) return "green";
        if (speed >= SPEED_FAIR) return "orange";
        return "red";
    }

    if (speed >= LATENCY_BAD) return "red";
    if (speed >= LATENCY_FAIR) return "orange";
    return "green";
}
