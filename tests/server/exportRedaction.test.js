import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readSource, bodyOf } from "../helpers/source.js";
import { REDACTED_URL, withoutUrlCredentials } from "../../server/util/urlCredentials.js";
import { announcedValue } from "../../server/controller/config.js";

/**
 * A credential does not stop being one for living inside a URL.
 *
 * The redacted export nulls a node's `password` column and skips the admin
 * hash, which is the whole of what it understood a secret to be. But a node URL
 * carries userinfo - `http://admin:hunter2@node.lan` is a working address, and
 * validateInput accepts it because `new URL` parses it - and safeRequest passes
 * that URL to http.request, which honours the credential. So an operator
 * fronting a child node with basic auth had it written into the file the export
 * stamps `secretsRedacted: true`, which is the file people attach to bug
 * reports and sync to cloud backups.
 *
 * The address itself is kept, because a restore that dropped the node's URL
 * would bring back a node pointing nowhere. Only the credential goes.
 */
describe("withoutUrlCredentials", () => {
    it("strips userinfo and keeps the address", () => {
        assert.equal(withoutUrlCredentials("http://admin:hunter2@node.lan:5216"),
            "http://node.lan:5216");
    });

    it("strips a username with no password", () => {
        assert.equal(withoutUrlCredentials("http://admin@node.lan:5216"), "http://node.lan:5216");
    });

    it("keeps the path, the query and the port", () => {
        assert.equal(withoutUrlCredentials("https://u:p@node.lan:8443/api/v2?x=1"),
            "https://node.lan:8443/api/v2?x=1");
    });

    /**
     * And it adds nothing. Clearing the credential on a parsed URL and
     * serialising it back turns an empty path into "/", and a node URL with a
     * trailing slash is its own bug: the proxy builds its target by
     * concatenation, so a restored "http://node.lan:5216/" asks the child for
     * "//api/config", which its router does not match. A redaction that
     * rewrites the address it keeps is not a redaction.
     */
    it("does not add a trailing slash to a bare origin", () => {
        assert.equal(withoutUrlCredentials("http://admin:hunter2@node.lan:5216"), "http://node.lan:5216");
        assert.doesNotMatch(withoutUrlCredentials("http://admin@node.lan:5216"), /\/$/);
    });

    // The last @, because a password is allowed to contain one.
    it("strips a password that carries an at sign", () => {
        assert.equal(withoutUrlCredentials("http://admin:hunt@er2@node.lan:5216"), "http://node.lan:5216");
    });

    // The ordinary node, which must come back from a backup byte for byte.
    it("leaves a URL that carries no credential exactly as it was", () => {
        for (const url of ["http://192.168.1.50:5216", "https://node.example/api", "http://[fd00::1]:5216"])
            assert.equal(withoutUrlCredentials(url), url);
    });

    /**
     * A value that will not parse is answered with, rather than dropped or
     * thrown over: an unparseable node URL is already stored on some instance -
     * an unbracketed IPv6 literal is the realistic way - and an export is not
     * the place to discover it. What it carries is another matter, and the
     * describe below is about that.
     */
    it("hands back something it cannot parse", () => {
        assert.equal(withoutUrlCredentials("not a url"), "not a url");
        assert.equal(withoutUrlCredentials(""), "");
        assert.equal(withoutUrlCredentials(null), null);
    });

    /**
     * The two ways a URL can carry userinfo without spelling "://" before it.
     *
     * A textual walk that looks for "://" and stops the authority at "/", "?"
     * or "#" is not the walk the URL parser takes, and where the two disagree
     * the redaction rewrites an address it promised only to shorten. Both of
     * these parse - which is the whole reason they are stored in the first
     * place, since the field only has to satisfy `new URL` - so both reach this
     * function.
     */
    it("keeps the address when the scheme carries no slashes", () => {
        // Special schemes ignore however many slashes were written, so this is
        // node.lan to `new URL`, to safeRequest and to http.request. Reading
        // three characters past the colon took the redaction into the scheme.
        assert.equal(new URL(withoutUrlCredentials("http:admin:hunter2@node.lan/")).hostname, "node.lan");
        assert.doesNotMatch(withoutUrlCredentials("http:admin:hunter2@node.lan/"), /hunter2/);
    });

    it("keeps the address when a backslash ends the authority", () => {
        // A backslash terminates the authority exactly as a slash does, so this
        // address is evil.com and everything after it is the path. Scanning
        // only for "/?#" ran the walk into that path and took its "@" instead,
        // which answered good.com - a redaction that silently repoints a node.
        const redacted = withoutUrlCredentials("http://admin:pw@evil.com\\@good.com/");

        assert.equal(new URL(redacted).hostname, "evil.com");
        assert.doesNotMatch(redacted, /admin:pw/);
    });

    /**
     * And the general form of both, which is what actually keeps them fixed.
     *
     * The two cases above are the ones that were found; the guarantee is that
     * no input can be redacted into a different target. Whatever the textual
     * surgery produces is parsed back and compared against the address that
     * went in, so a walk that ever disagrees with the parser again is caught
     * here rather than in a restored backup.
     */
    it("never redacts one address into another", () => {
        const targets = [
            "http://admin:hunter2@node.lan:5216",
            "http://admin:hunt@er2@node.lan:5216/x?y=1#z",
            "https://u:p@node.lan:8443/api/v2?x=1",
            "http:admin:hunter2@node.lan/",
            "http://admin:pw@evil.com\\@good.com/",
            "http://admin:pw@[fd00::1]:5216/api"
        ];

        for (const target of targets) {
            const before = new URL(target);
            const after = new URL(withoutUrlCredentials(target));

            assert.equal(after.host, before.host, `${target} was redacted to a different host`);
            assert.equal(after.protocol, before.protocol, `${target} changed scheme`);
            assert.equal(after.pathname, before.pathname, `${target} changed path`);
            assert.equal(after.username, "", `${target} kept its username`);
            assert.equal(after.password, "", `${target} kept its password`);
        }
    });
});

/**
 * And a credential does not stop being one for living inside a URL the parser
 * refuses.
 *
 * This branch used to hand the value straight back, on a docstring that said it
 * "carries no userinfo a parser could find, so passing it through leaks
 * nothing". The first half is true and the second does not follow: a parser
 * cannot find it, and the credential is still in the text - which is the thing
 * that leaves.
 *
 * Where it leaves to is the reason this is not merely untidy. Gotify's and
 * influxdb's `url` fields are not `secret: true` and use the same permissive
 * /^https?:\/\/\S+$/, so `withoutSecrets` never blanks them and this function is
 * the whole of what protects them - and `withoutSecrets` answers an untrusted
 * reader at routes/integrations.js as well as building the export stamped
 * `secretsRedacted: true`. So `http://myspeed:hunter2@fd00::1:8086` - an
 * unbracketed IPv6 literal with basic auth, which is exactly the way this
 * module's own docstring says an unparseable URL comes to be stored - went to a
 * demo instance's visitor and into the backup people attach to bug reports.
 */
describe("withoutUrlCredentials on a URL that will not parse", () => {
    // Each of these throws in `new URL`, which is what makes them this
    // describe's business rather than the one above's.
    const UNPARSEABLE = [
        "http://admin:hunter2@fd00::1:5216",
        "http://myspeed:hunter2@fd00::1:8086",
        "https://user:s3cret@2001:db8::1/webhook/x",
        "https://u:p@n8n.example.com:84433/webhook/2f8c1e",
        "http://admin:hunt@er2@fd00::1:5216"
    ];

    it("is the branch these actually take", () => {
        for (const url of UNPARSEABLE)
            assert.throws(() => new URL(url), `${url} parses, so it never reaches the branch under test`);
    });

    // The two typos that get an unparseable URL stored in the first place: a
    // host written without its brackets, and a port outside the range.
    it("strips userinfo from an unbracketed IPv6 literal", () => {
        assert.equal(withoutUrlCredentials("http://admin:hunter2@fd00::1:5216"), "http://fd00::1:5216");
        assert.equal(withoutUrlCredentials("http://myspeed:hunter2@fd00::1:8086"), "http://fd00::1:8086");
    });

    it("strips it from an out-of-range port, and keeps the path", () => {
        assert.equal(withoutUrlCredentials("https://u:p@n8n.example.com:84433/webhook/2f8c1e"),
            "https://n8n.example.com:84433/webhook/2f8c1e");
    });

    // The last @, because a password is allowed to contain one - the same rule
    // the parseable walk follows, for the same reason.
    it("strips a password that carries an at sign", () => {
        assert.equal(withoutUrlCredentials("http://admin:hunt@er2@fd00::1:5216"), "http://fd00::1:5216");
    });

    /**
     * And an address with no credential in it comes back byte for byte, which
     * is what keeps a restore honest: the unparseable URL an instance already
     * stores is not something the export gets to quietly rewrite.
     */
    it("leaves an unparseable URL that carries no credential exactly as it was", () => {
        for (const url of ["http://fd00::1:8086/write", "https://2001:db8::1/ping/1c0e3a9f", "http://host:PORT/"])
            assert.equal(withoutUrlCredentials(url), url);
    });

    /**
     * Where the walk cannot vouch for its answer, the answer is a placeholder.
     *
     * The parseable path re-parses what the surgery produced and holds it
     * against what went in; there is no parse to appeal to here, so the guard
     * has to be textual too: every "@" the value carries has to fall inside the
     * authority the walk found. One that does not means the walk and the
     * credential disagree about where the authority ended - `user:pa/ss@host`
     * is a password with a slash in it to the person who typed it and a host of
     * `user:pa` to the walk - and the safe answer to a disagreement is to drop
     * the value. A placeholder is useless to a restore; a credential handed to
     * a stranger is worse.
     */
    it("drops a value whose at signs the walk cannot place", () => {
        assert.equal(withoutUrlCredentials("http://user:pa/ss@fd00::1:8086/write"), REDACTED_URL);
        assert.equal(withoutUrlCredentials("http://admin:pw@fd00::1:5216\\@good.com/"), REDACTED_URL);
    });

    /**
     * The general form, and the one that actually holds this closed: whatever
     * comes back out of the unparseable branch carries no "@" at all. Userinfo
     * is by definition the text before one, so a value with none has none - no
     * case analysis needed, and no fixture list that the next spelling can slip
     * past.
     */
    it("never answers with anything that could still hold userinfo", () => {
        const values = [
            ...UNPARSEABLE,
            "http://user:pa/ss@fd00::1:8086/write",
            "http://admin:pw@fd00::1:5216\\@good.com/",
            "http://fd00::1:8086/write?to=a@b.com"
        ];

        for (const value of values) {
            const redacted = withoutUrlCredentials(value);

            assert.doesNotMatch(redacted, /@/, `${value} came back with an at sign still in it`);
            assert.doesNotMatch(redacted, /hunter2|s3cret|hunt@er2|:p@|:pw@|pa\/ss/,
                `${value} came back with its credential`);
        }
    });
});

/**
 * And the export applies it - to the nodes, and to the one config value that is
 * a URL an operator can put a credential in.
 *
 * libreUrl is the librespeed backend address, and GET /api/config already
 * withholds it from a reader who is not the operator - so the redacted backup
 * was handing out a value the live API refuses to that same caller.
 */
/**
 * Not every string this touches is a URL, and the ones that are not must come
 * back exactly as they went in.
 *
 * withoutSecrets runs this over *every* remaining string field of every
 * integration - deliberately, so the next integration with an endpoint does not
 * have to be remembered there - and several of those fields are free text that
 * is not secret: an e-mail subject, a Discord display name, a Gotify title. An
 * "@" is ordinary in all of them. The walk that redacts an unparseable URL will
 * happily read "Alerts@office" as userinfo on a host called "office", so the
 * unparseable branch is gated on the value looking like one of the schemes this
 * app actually stores credentials in.
 *
 * The cost of getting this wrong is not cosmetic: withoutSecrets answers an
 * untrusted reader and builds the export a restore reads back, so a subject
 * line that lost its first half would be restored that way.
 */
describe("withoutUrlCredentials on something that is not a URL", () => {
    const UNTOUCHED = [
        "MySpeed @ home: test failed",
        "Alerts@office",
        "Report: results @ noon",
        "notify@myspeed",
        "alerts@example.com",
        "Company Alerts <alerts@example.com>",
        "ops+myspeed@example.org",
        "a plain subject line",
        "myspeed/tests",
        "#alerts"
    ];

    for (const value of UNTOUCHED)
        it(`hands back ${JSON.stringify(value)} unchanged`, () => {
            assert.equal(withoutUrlCredentials(value), value);
        });

    // The gate is the scheme, not the "@": a real credential in a real URL is
    // still redacted, parseable or not.
    it("still redacts the schemes it is for", () => {
        assert.equal(withoutUrlCredentials("http://admin:hunter2@fd00::1:5216"), "http://fd00::1:5216");
        assert.equal(withoutUrlCredentials("http://admin:hunter2@node.lan:5216"), "http://node.lan:5216");
    });
});

describe("the redacted export", () => {
    const source = readSource("server/controller/config.js");

    it("strips the credential from every node URL", () => {
        assert.match(source, /withoutUrlCredentials\(row\.url\)/,
            "a node URL leaves in a redacted backup with its userinfo attached");
    });

    // The librespeed backend URL lives on the target rows now, and it is the
    // same kind of value a node URL is: a URL, allowed userinfo. Both halves
    // pinned - the strip and its redaction switch - because either alone
    // ships the credential verbatim in a file stamped secretsRedacted.
    it("strips it from a libre target's endpoint too", () => {
        assert.match(source, /withoutUrlCredentials\(row\.endpoint\)/,
            "a target endpoint leaves in a redacted backup with its userinfo attached");
        assert.match(source, /includeSecrets \? targetRows\s*:/,
            "the endpoint strip is no longer behind the redaction switch");
    });

    // And the config half keeps its machinery, list-driven, for the next
    // credential-shaped config value.
    it("keeps the config half reading the credential list", () => {
        assert.match(source, /CREDENTIAL_BEARING_KEYS\.includes\([^)]*\)\s*\?\s*withoutUrlCredentials/,
            "the config half of the export no longer consults the list at all");
    });

    // The full export is the one that exists to carry credentials - a restore
    // from it has to bring the instance back exactly as it was.
    it("leaves a full export untouched", () => {
        assert.match(source, /includeSecrets \? nodeRows\s*:/,
            "the credential strip is no longer behind the redaction switch");
    });
});

/**
 * And the other way the same value leaves the instance.
 *
 * The export is not the only reader of libreUrl. Every save fires a
 * `configUpdated` event carrying the key and its new value, and the webhook and
 * discord modules deliver that to whatever address the operator configured -
 * over plain http on a LAN, as often as not. That announcement redacted exactly
 * one key, `password`, so the librespeed backend URL went out verbatim: an
 * address whose userinfo the export has stripped since it learned a URL can
 * carry a credential, and which GET /api/config already withholds from a reader
 * who is not the operator.
 *
 * The same list decides it in both places. Two lists would drift the first time
 * a key was added to one of them, which is precisely the drift that left this
 * half behind.
 */
describe("what a configUpdated event carries", () => {
    it("never carries the password, hashed or otherwise", () => {
        assert.equal(announcedValue("password", "$2b$10$abcdefghijklmnopqrstuv"), "protected");
    });

    // libreUrl - the value this describe existed for - lives on the target
    // rows now and never passes through announcedValue; the targets routes
    // fire no configUpdated events. The password case and the list plumbing
    // stay, because the next credential-shaped config value inherits them.

    // An ordinary setting is announced as it was stored. Redacting more than the
    // credentials would make the event useless to the consumers it exists for.
    it("passes an ordinary value through untouched", () => {
        assert.equal(announcedValue("cron", "0 * * * *"), "0 * * * *");
        assert.equal(announcedValue("download", "500"), "500");
    });

    /**
     * And the announcement is actually made through it.
     *
     * Everything above tests the helper. A helper nothing calls is the same
     * disclosure with a test suite over it: put the old
     * `key === "password" ? "protected" : newValue` back into updateValue and
     * every assertion here still passes while libreUrl goes out to the webhook
     * with its credential attached.
     */
    it("routes single and grouped writes through the same redacting announcement", () => {
        const source = readSource("server/controller/config.js");
        const announce = bodyOf(source, "const announceConfigChange");

        assert.match(announce, /triggerEvent\("configUpdated",[^)]*announcedValue\(/,
            "the event no longer applies the central redaction");
        for (const caller of ["const writeValue", "const writeAndApplySchedule"]) {
            const body = bodyOf(source, caller);

            assert.match(body, /announceConfigChange\(/, caller + " skips the redacting helper");
            assert.doesNotMatch(body, /triggerEvent\(\s*["']configUpdated["']/,
                caller + " builds an event outside the redacting helper");
            assert.doesNotMatch(body, /key === "password" \? "protected" : newValue/,
                caller + " revived inline, password-only redaction");
        }
    });

    /**
     * The one that ties the two halves together: whatever the export treats as
     * credential-bearing, the announcement has to treat the same way. A key
     * added to the list for the export alone is this bug again under a new name.
     */
    it("redacts every key the export redacts", () => {
        const source = readSource("server/controller/config.js");
        const declared = source.match(/CREDENTIAL_BEARING_KEYS = \[([^\]]*)\]/);

        assert.ok(declared, "the export no longer names the keys that can carry a credential");

        // Empty today - libreUrl moved onto the target rows - and the loop is
        // what makes the next entry safe: a key added for the export alone is
        // announced verbatim, which is this bug again under a new name.
        const keys = [...declared[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);

        for (const key of keys)
            assert.equal(announcedValue(key, "http://admin:hunter2@host.lan"), "http://host.lan",
                `${key} is redacted in the export but announced verbatim`);
    });
});
