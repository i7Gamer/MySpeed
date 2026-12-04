import { phrase } from '../util/notificationLocale.js';
import { lazyImport } from "../util/lazyImport.js";
import { replaceVariables, truncate } from "../util/helpers.js";
import { checkOutboundHost } from "../util/safeUrl.js";
import { noteActivity } from "../util/integrationActivity.js";
import { transportOptions } from "../util/smtpOptions.js";
import { queueSmtpDelivery, SmtpQueueFullError } from "../util/smtpDeliveryQueue.js";
import { wantsDigest } from "../util/digestOptIn.js";
import { IP_CHANGED_EVENT } from "../util/connectionChange.js";
import { OUTAGE_EVENT, OUTAGE_SUMMARY, RECOVERED_EVENT } from "../util/outage.js";

/**
 * Email, which is upstream #1259.
 *
 * The one notification channel missing from the eight, and the only one that is
 * not an HTTP POST - so none of util/http.js reaches it. Two things that every
 * other module inherits from there have to be rebuilt in this file, and they are
 * the reason it is longer than gotify: the address guard 1.3.4 put in front of
 * every outbound send, and the activity note that turns a failure into "this
 * endpoint is not working" on the integration card.
 *
 * nodemailer rather than a hand-written SMTP client. The protocol's long tail -
 * STARTTLS against implicit TLS, which AUTH mechanism a given server offers,
 * multi-line continuations, dot-stuffing, header encoding - lives in other
 * people's mail servers rather than in anything this project controls, which is
 * the opposite of the case for the bun-sqlite shim next door. It carries no
 * dependencies of its own, so the usual argument against a library does not
 * apply here.
 */

// Both body templates name the target: on a multi-target instance every
// message otherwise reads identically whether it describes the WAN or the LAN
// box.
/**
 * The messages a notifier sends when nothing was edited, in the language the
 * integration was set to - see util/notificationLocale.js. A function of the
 * language rather than a constant, because the language is the integration's
 * own setting and two integrations may hold two.
 */
const defaults = (language) => {
    const word = (key) => phrase(language, key);

    return {
        finished_subject: word("finished_subject"),
        finished: `${word("finished")}:\n${word("target")}: %targetName%\n${word("ping")}: %ping% ms (±%jitter% ms)\n${word("download")}: %download% Mbps\n${word("upload")}: %upload% Mbps%alertSummary%`,
        error_subject: word("failed_subject"),
        failed: `${word("failed")}.\n${word("target")}: %targetName%\n${word("reason")}: %error%`,
        connection_changed_subject: word("connection_changed_subject"),
        ipChanged: `${word("connection_changed")}.\n${word("target")}: %targetName%\n%connectionChanges%`,
        outage_subject: word("outage_subject"),
        outage: `${word("outage")}.\n${word("target")}: %targetName%\n%${OUTAGE_SUMMARY}%`,
        recovered_subject: word("recovered_subject"),
        recovered: `${word("recovered")}.\n${word("target")}: %targetName%\n%${OUTAGE_SUMMARY}%`
    };
};

/**
 * The name in front of the address, so a mailbox shows what sent the message
 * without a field asking for it.
 *
 * Only the address is the operator's: relays commonly require the addr-spec to
 * match the identity that authenticated, and a display name in front of it does
 * not affect that.
 */
const SENDER_NAME = "MySpeed";

/**
 * How much subject a header may carry.
 *
 * A header is not a body. The failure template can interpolate `%error%`, which
 * carries up to cliOutput's MAX_ERROR_LENGTH of raw CLI output - and a subject
 * that long is refused outright by some servers and folded into nonsense by
 * others, which loses the alert rather than shortening it. Well inside the 998
 * octets a line may hold once folding and any encoding are accounted for.
 */
export const SUBJECT_LIMIT = 200;

/**
 * One address, in the shape both fields want it.
 *
 * Deliberately a bare addr-spec rather than `Name <addr>`. A display name is put
 * in front of the sender below, and allowing one here would mean parsing the
 * angle brackets to find the addr-spec - which is the part a relay checks
 * against the identity that authenticated, and the part a recipient list has to
 * be split on.
 *
 * `<`, `>` and `,` are excluded from every position on purpose: they are the
 * characters that would let one value become two, or become a header of its own.
 */
const ADDRESS = String.raw`[^\s@<>,]+@[^\s@<>,.]+(?:\.[^\s@<>,.]+)+`;

const ONE_ADDRESS = new RegExp(`^${ADDRESS}$`);

/**
 * One or more, comma-separated.
 *
 * Built from the same fragment rather than a looser "anything with commas in
 * it", so a list is refused whole when any one address in it is malformed. A
 * relay handed `ops@example.com,nonsense` answers 550 for the bad one and the
 * notification is lost - or, worse, delivered to some and not others with
 * nothing said.
 */
// String.raw, like the fragment above: a template literal reduces an
// unrecognised escape, so a plain `\s` here would have compiled to a literal "s"
// and the pattern would have refused every list with a space in it while
// accepting "opss,soncall".
const SPACE = String.raw`\s*`;

const ADDRESS_LIST = new RegExp(`^${SPACE}${ADDRESS}(?:${SPACE},${SPACE}${ADDRESS})*${SPACE}$`);

/**
 * The stored value as a relay wants to read it: one comma-and-space separated
 * list, however it was typed.
 */
const recipientList = (value) => String(value ?? "").split(",").map((address) => address.trim())
    .filter(Boolean).join(", ");

/**
 * A subject that cannot become more than a subject.
 *
 * A header ends at the newline, so one inside this value would end it early and
 * let whatever follows be read as a header of its own - a `Bcc:` among it, on a
 * value the operator typed into their own template. nodemailer encodes what it
 * is given rather than refusing it, so the cut is ours to make.
 *
 * Collapsed to a space rather than dropped, so two lines of a pasted subject do
 * not run together into one word.
 */
const headerSafe = (value) => truncate(String(value).replace(/[\r\n]+/g, " ").trim(), SUBJECT_LIMIT);

/**
 * A digest's own first line, which is what its subject says.
 *
 * The line names the cadence and the window it covers, so the subject is taken
 * from the body rather than worded a second time - two wordings of one thing
 * are two things to keep in step. Well inside SUBJECT_LIMIT, and headerSafe
 * holds it there in any case.
 */
const firstLine = (text) => String(text).split("\n", 1)[0];


/**
 * An address the module is willing to dial.
 *
 * The guard util/http.js applies to every other integration, reached here
 * through checkOutboundHost because there is no URL to hand it - just a host and
 * a port. Loopback and the LAN stay allowed, which is the same policy and the
 * one that matters most for mail: a relay on the operator's own network is the
 * ordinary case rather than the suspicious one.
 */
const refuseBlocked = (host, activity) => {
    const target = checkOutboundHost(host);
    if (target.safe) return false;

    noteActivity(activity, true);
    console.error(`Integration request to ${host} failed: ${target.reason}`);

    return true;
};

/**
 * What nodemailer is asked to build.
 *
 * `secure` is "wrap the socket in TLS immediately", which is port 465. False is
 * not plaintext: the session must upgrade through STARTTLS, which is what port
 * 587 does, and fails if it cannot - see allowsPlaintext in smtpOptions.js for
 * why "when the server offers it" was not enough, and for the opt-out.
 *
 * `auth` is omitted rather than sent empty when no username is set. A relay that
 * needs no credentials is ordinary on a LAN, and nodemailer answers an auth
 * object carrying an empty user by trying to authenticate anyway.
 *
 * `allowInternalNetworkInterfaces` keeps address families on internal network
 * adapters eligible for DNS resolution. Local relays remain supported; the
 * literal guard and guarded socket resolver enforce the destination policy.
 *
 * Connection, greeting and socket-inactivity limits remain shorter than the
 * whole-delivery deadline in send(). DNS keeps its existing query limits and
 * shared resolver cache.
 */
export {transportOptions};

/**
 * nodemailer, loaded at the first send rather than when the integration
 * registry is built: its import costs ~19 MiB on every instance, and most never
 * configure email - see util/lazyImport.js.
 */
const loadNodemailer = lazyImport(() => import("nodemailer"));

// Progress can reset a socket inactivity timer. Once dequeued, a send has one
// minute across resolution, connection, greeting and delivery.
const SMTP_DELIVERY_DEADLINE_MS = 60_000;

/**
 * @param createTransport passed only by tests; production lazily loads nodemailer.
 * @param scheduleDelivery tests can exercise a small disposable queue here.
 */
export default (registerEvent, createTransport, scheduleDelivery = queueSmtpDelivery) => {
    const deliver = async (c, subject, text) => {
        const controller = new AbortController();
        const deadline = setTimeout(() => controller.abort(new Error("SMTP delivery deadline exceeded")),
            SMTP_DELIVERY_DEADLINE_MS);
        try {
            const create = createTransport ?? (await loadNodemailer()).default.createTransport;
            controller.signal.throwIfAborted();
            const transport = create(transportOptions(c, controller.signal));

            await transport.sendMail({
                signal: controller.signal,
                from: `${SENDER_NAME} <${c.from}>`,
                to: recipientList(c.to),
                subject: headerSafe(subject),
                text
            });
        } finally {
            clearTimeout(deadline);
        }
    };

    const send = async (c, subject, text, activity) => {
        if (refuseBlocked(c.host, activity)) return;

        try {
            await scheduleDelivery(() => deliver(c, subject, text));
            noteActivity(activity, false);
        } catch (error) {
            // Report refusals, queue expiry, and send failures the same way the
            // integration card reports other delivery failures. Only the first
            // refusal per full-queue period needs to write a log line.
            noteActivity(activity, true);
            if (error instanceof SmtpQueueFullError) {
                if (error.report) console.error(error.message);
            } else {
                console.error(`Integration request to ${c.host} failed: ${error?.message ?? error}`);
            }
        }
    };

    // `zone` is the instance's own clock, resolved once per event by
    // triggerEvent from the stored timezone setting - see discord.js for why
    // the six clock names could not go on being read off the process clock. The
    // subject lines take it too: they substitute exactly as the bodies do, and
    // a subject naming an hour the body contradicts is worse than either.
    registerEvent('testFinished', async ({data: c}, data, activity, zone) => {
        if (c.send_finished) await send(c,
            replaceVariables(c.finished_subject || defaults(c.language).finished_subject, data, zone),
            replaceVariables(c.finished_message || defaults(c.language).finished, data, zone), activity);
    });

    registerEvent('testFailed', async ({data: c}, failure, activity, zone) => {
        if (c.send_failed) await send(c,
            replaceVariables(c.error_subject || defaults(c.language).error_subject, failure, zone),
            replaceVariables(c.error_message || defaults(c.language).failed, failure, zone), activity);
    });

    // No custom subject of its own: the two the form already carries are the
    // ones a mailbox rule sorts on, and a change is rare enough that a fourth
    // text field would buy one string.
    registerEvent(IP_CHANGED_EVENT, async ({data: c}, change, activity, zone) => {
        if (c.send_ip_changed) await send(c,
            replaceVariables(defaults(c.language).connection_changed_subject, change, zone),
            replaceVariables(c.ip_changed_message || defaults(c.language).ipChanged, change, zone), activity);
    });

    // Fixed subjects, for the reason the change's is: two more text fields
    // would buy two strings a mailbox rule can already sort on.
    registerEvent(OUTAGE_EVENT, async ({data: c}, outage, activity, zone) => {
        if (c.send_outage) await send(c,
            replaceVariables(defaults(c.language).outage_subject, outage, zone),
            replaceVariables(c.outage_message || defaults(c.language).outage, outage, zone), activity);
    });

    registerEvent(RECOVERED_EVENT, async ({data: c}, recovery, activity, zone) => {
        if (c.send_outage) await send(c,
            replaceVariables(defaults(c.language).recovered_subject, recovery, zone),
            replaceVariables(c.recovered_message || defaults(c.language).recovered, recovery, zone), activity);
    });

    registerEvent('digestReady', async ({data: c}, payload, activity) => {
        // No template of its own on either half. The other two events are
        // worded per instance because they describe one test; a digest is the
        // same report for everybody, and the body already reads as prose.
        if (wantsDigest(c, payload.kind))
            await send(c, firstLine(payload.text), payload.text, activity);
    });

    return {
        // Opts in to the shared threshold settings; isNotifier in
        // controller/integrations.js explains the flag.
        notifier: true,
        // And to the language setting, because what it sends is prose a person
        // reads; isLocalised in controller/integrations.js explains this one.
        localised: true,
        icon: "fa-solid fa-envelope",
        fields: [
            // A host or an address, and not a URL: this is dialled directly
            // rather than fetched, so a scheme or a path in here names nothing
            // and would be silently ignored at connect time. Anchored, as every
            // pattern here is - `test` matches anywhere otherwise.
            {name: "host", type: "text", required: true, regex: /^\[?[A-Za-z0-9._:-]+]?$/},
            // A number rather than a pattern, so the range is stated once and
            // read by validateInput rather than spelled out as a regex nobody
            // can check by eye.
            {name: "port", type: "number", required: true, min: 1, max: 65535},
            {name: "secure", type: "boolean", required: false},
            /*
             * Neither half is required: a relay that needs no login is ordinary
             * on a LAN. Both are withheld though - the password because it is
             * the credential, and the username because on most relays it *is*
             * the mailbox address, so disclosing it turns a password guess into
             * a targeted one.
             */
            {name: "username", type: "text", required: false, secret: true},
            {name: "password", type: "text", required: false, secret: true},
            /*
             * Withheld for a different reason from every other secret here:
             * these are somebody's mailboxes rather than a capability. A demo
             * visitor has no business reading the operator's address, and a
             * config export is a file people attach to bug reports.
             *
             * The relay host and port stay in the clear on purpose. A hostname
             * is not a capability - reaching it still needs the credentials
             * above - and blanking it would cost the diagnosis such an export
             * exists for.
             *
             * Deliberately a bare address on both. A display name is put in
             * front of the sender above, and allowing one here would mean
             * parsing `Name <addr>` to find the addr-spec, which is the part a
             * relay checks against the identity that authenticated.
             */
            {name: "from", type: "text", required: true, secret: true, regex: ONE_ADDRESS},
            // A list, unlike the sender: an alert usually wants an operator and
            // whoever is on call, and one address per integration would mean a
            // second one configured identically. Spacing either side of the
            // comma is tolerated because a list pasted out of a mail client
            // carries it; recipientList below tidies it on the way out.
            {name: "to", type: "text", required: true, secret: true, regex: ADDRESS_LIST},
            {name: "send_finished", type: "boolean", required: false},
            {name: "finished_subject", type: "text", required: false},
            {name: "finished_message", type: "textarea", required: false},
            {name: "send_failed", type: "boolean", required: false},
            {name: "error_subject", type: "text", required: false},
            {name: "error_message", type: "textarea", required: false}
        ]
    };
};
