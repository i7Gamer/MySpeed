import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { bootServer, api } from "./helpers/boot.js";
import nodeModel from "../../server/models/Node.js";

const nodeModelFor = () => nodeModel;

let server;
let upstream;
let upstreamUrl;
let nodeId;

/** Requests the fake node received, so the proxy's header handling is observable. */
let received = [];

/** How many /api/hang requests arrived, and how many were closed unanswered. */
let hangReceived = 0;
let hangClosed = 0;

const CSV_BODY = "id,ping,download\r\n1,10,100";

const NODE_PASSWORD = "childsecret";
const BASE_PATH = "/monitor";
const QUIET_HOURS = {atomicQuietHours: true, quietHoursStart: "21:00", quietHoursEnd: "07:00", timezone: "Etc/UTC"};

/**
 * A stand-in for a child MySpeed instance. It answers the handshake
 * checkStatus() performs and serves one JSON and one CSV endpoint, which is
 * enough to tell a faithful proxy from one that rewrites the body.
 */
const startUpstream = () => new Promise((resolve) => {
    const node = http.createServer((req, res) => {
        received.push({url: req.url, method: req.method, headers: req.headers});

        if (req.url.startsWith("/api/config")) {
            // A node with a password refuses a caller presenting the wrong one.
            // That is what makes "check the password before storing it"
            // meaningful - and what makes checking the sentinel for *clearing*
            // it wrong, since no node ever accepts "none" as a password.
            if (req.headers["x-password"] !== encodeURIComponent(NODE_PASSWORD)) {
                res.writeHead(401, {"content-type": "application/json"});
                return res.end(JSON.stringify({
                    message: "Please provide the correct password in the header",
                    type: "PASSWORD_REQUIRED"
                }));
            }

            // A child cannot choose the dashboard's cache policy. Use the
            // same upstream header on an ordinary route and a schedule read.
            const headers = {"content-type": "application/json", "cache-control": "public, max-age=300"};
            if (/^\/api\/config\/quietHours\/?(?:\?|$)/i.test(req.url)) {
                if (req.url.endsWith("?legacy")) {
                    res.writeHead(404, headers);
                    return res.end(JSON.stringify({message: "Route not found"}));
                }
                res.writeHead(200, headers);
                return res.end(JSON.stringify(QUIET_HOURS));
            }
            res.writeHead(200, headers);
            return res.end(JSON.stringify({ping: "25", download: "100", viewMode: false}));
        }

        if (req.url.startsWith("/nested/api/")) {
            // The parent sets policy even when a child suggests caching or
            // doesn't know this endpoint. No other child header is needed.
            const status = {
                "/nested/api/speedtests/101/nearby": 200,
                "/nested/api/SpeedTests/101/NearBy/": 200,
                "/nested/api/speedtests/bad/nearby": 400,
                "/nested/api/speedtests/101/nearby/?minutes=1": 400,
                "/nested/api/speedtests/101": 200
            }[req.url] ?? 404;
            res.writeHead(status, {"content-type": "application/json", "cache-control": "public, max-age=300",
                "x-child-internal": "fixture"});
            return res.end(JSON.stringify(status === 200 ? {id: 101} : {message: "Unavailable"}));
        }

        if (req.url.startsWith("/api/speedtests/export")) {
            res.writeHead(200, {
                "content-type": "text/csv",
                "content-disposition": 'attachment; filename="myspeed-export.csv"'
            });
            return res.end(CSV_BODY);
        }

        if (req.url.startsWith("/api/redirect-me")) {
            res.writeHead(302, {location: "http://169.254.169.254/latest/meta-data"});
            return res.end();
        }

        // A revalidated read. Express answers a conditional request with a bare
        // 304 while the caller's validator still matches, which is what the
        // dashboard's polling produces as soon as a node's answer stops
        // changing - i.e. for the whole gap between two speedtests.
        if (req.url.startsWith("/api/cached")) {
            if (req.headers["if-none-match"]) {
                res.writeHead(304, {etag: 'W/"same"'});
                return res.end();
            }

            res.writeHead(200, {"content-type": "application/json", etag: 'W/"same"'});
            return res.end(JSON.stringify({fresh: true}));
        }

        // A node that has stopped being a MySpeed instance: compromised, or a
        // hostname that changed hands. It answers a document rather than an API.
        if (req.url.startsWith("/api/hostile")) {
            res.writeHead(200, {"content-type": "text/html"});
            return res.end("<script>fetch('/api/storage/config?includeSecrets=true')</script>");
        }

        if (req.url.startsWith("/api/speedtests/status")) {
            res.writeHead(200, {"content-type": "application/json"});
            return res.end(JSON.stringify({paused: false, running: false}));
        }

        // The shape a child answers with while it already has as many password
        // comparisons running for this caller as it will run at once.
        if (req.url.startsWith("/api/busy")) {
            res.writeHead(503, {"content-type": "application/json", "retry-after": "1"});
            return res.end(JSON.stringify({message: "The server is busy checking passwords. Please try again",
                type: "SERVER_BUSY"}));
        }

        // What a reverse proxy in front of a stopped container answers. Same
        // status, no MySpeed body - and that address will never start working.
        if (req.url.startsWith("/api/gateway-down")) {
            res.writeHead(503, {"content-type": "text/html"});
            return res.end("<html><body>503 Service Temporarily Unavailable</body></html>");
        }

        // Accepts and then says nothing, so a disconnecting caller is the only
        // thing that can end the exchange.
        if (req.url.startsWith("/api/hang")) {
            hangReceived += 1;
            res.on("close", () => { hangClosed += 1; });
            return;
        }

        res.writeHead(404, {"content-type": "application/json"});
        res.end(JSON.stringify({message: "Route not found"}));
    });

    node.listen(0, "127.0.0.1", () => resolve(node));
});

before(async () => {
    // The stand-in node listens on loopback, which the SSRF guard refuses by
    // default - a real node is never the machine MySpeed itself runs on. This is
    // the documented opt-out, and exercising it here keeps it honest.
    process.env.ALLOW_LOCAL_NODES = "true";
    process.env.BASE_PATH = BASE_PATH;

    server = await bootServer();
    upstream = await startUpstream();
    upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

    const {body} = await api(server.baseUrl, "/nodes", {
        method: "PUT",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({name: "child", url: upstreamUrl, password: NODE_PASSWORD})
    });

    nodeId = body.id;
});

after(async () => {
    await new Promise((resolve) => upstream.close(resolve));
    await server?.close();
    delete process.env.BASE_PATH;
});

describe("node proxy", () => {
    it("registers the child node", () => {
        assert.ok(nodeId, "the node was not created");
    });

    it("passes a JSON response through unchanged", async () => {
        const {status, body} = await api(server.baseUrl, `/nodes/${nodeId}/speedtests/status`);

        assert.equal(status, 200);
        assert.deepEqual(body, {paused: false, running: false});
    });

    it("makes selected-node quiet-hours GET uncacheable through a base path", async () => {
        const reply = await api(server.baseUrl + BASE_PATH, `/nodes/${nodeId}/config/quietHours?capability`,
            {cache: "no-store"});

        assert.equal(reply.status, 200, reply.text);
        assert.deepEqual(reply.body, QUIET_HOURS);
        assert.equal(received.at(-1).url, "/api/config/quietHours?capability");
        assert.equal(reply.headers.get("cache-control"), "no-store");
    });

    it("makes the equivalent HEAD uncacheable too", async () => {
        const reply = await api(server.baseUrl, `/nodes/${nodeId}/config/QuietHours/`, {method: "HEAD"});

        assert.equal(reply.status, 200);
        assert.equal(reply.text, "");
        assert.equal(received.at(-1).method, "HEAD");
        assert.equal(reply.headers.get("cache-control"), "no-store");
    });

    it("does not cache an older selected node's missing capability", async () => {
        const reply = await api(server.baseUrl, `/nodes/${nodeId}/config/quietHours?legacy`);

        assert.equal(reply.status, 404, reply.text);
        assert.deepEqual(reply.body, {message: "Route not found"});
        assert.equal(reply.headers.get("cache-control"), "no-store");
    });

    it("does not accept the child's cache policy for other requests", async () => {
        for (const [method, path] of [["GET", "/config"], ["PATCH", "/config/quietHours"]]) {
            const reply = await api(server.baseUrl, `/nodes/${nodeId}${path}`, {method});

            assert.equal(reply.status, 200, reply.text);
            assert.equal(received.at(-1).method, method);
            assert.equal(reply.headers.get("cache-control"), null);
        }
    });

    describe("nearby target cache policy", () => {
        let nested;
        before(async () => {
            nested = await nodeModelFor().create({name: "nested", url: upstreamUrl + "/nested/"});
        });
        after(async () => { await nested?.destroy(); });

        for (const [method, path, status, cache] of [
            ["GET", "/speedtests/101/nearby", 200, "no-store"],
            ["HEAD", "/speedtests/101/nearby", 200, "no-store"],
            ["GET", "/SpeedTests/101/NearBy/", 200, "no-store"],
            ["GET", "/speedtests/bad/nearby", 400, "no-store"],
            ["GET", "/speedtests/101/nearby/?minutes=1", 400, "no-store"],
            ["GET", "/speedtests/999/nearby", 404, "no-store"],
            ["HEAD", "/speedtests/999/nearby", 404, "no-store"],
            ["GET", "/speedtests/101", 200, null],
            ["GET", "/speedtests/101/nearby/history", 404, null],
            ["GET", "/speedtests/101/nearbyExtra", 404, null],
            ["POST", "/speedtests/101/nearby", 200, null]
        ]) {
            it(`sets the parent's policy for ${method} ${path} through both base paths`, async () => {
                const reply = await api(server.baseUrl + BASE_PATH, `/nodes/${nested.id}${path}`, {method});
                assert.equal(reply.status, status, reply.text);
                assert.equal(received.at(-1).url, "/nested/api" + path);
                assert.equal(received.at(-1).method, method);
                assert.equal(reply.headers.get("cache-control"), cache);
                assert.equal(reply.headers.get("x-child-internal"), null);
                if (method === "HEAD") assert.equal(reply.text, "");
            });
        }
    });

    /**
     * Regression: proxyRequest unconditionally ran response.json() and answered
     * with res.json(), so any non-JSON body became the literal `null`. Every
     * client request goes through /api/nodes/<id>/* while a node is selected,
     * so exporting CSV from a node view downloaded a file containing "null".
     */
    it("passes a CSV response through without JSON-decoding it", async () => {
        const {status, text} = await api(server.baseUrl,
            `/nodes/${nodeId}/speedtests/export?from=2026-08-01&to=2026-08-07&format=csv`);

        assert.equal(status, 200);
        assert.equal(text, CSV_BODY);
        assert.notEqual(text, "null");
    });

    it("forwards the upstream content type", async () => {
        const {headers} = await api(server.baseUrl,
            `/nodes/${nodeId}/speedtests/export?from=2026-08-01&to=2026-08-07&format=csv`);

        assert.match(headers.get("content-type"), /text\/csv/);
    });

    /**
     * 304 sits in the 3xx range and is not a redirect: it carries no Location
     * and means "your copy is still good".
     *
     * The proxy classified it by range alone and answered 502 "The node
     * redirected the request". The browser gets an ETag on every proxied 200 -
     * Express generates one - and revalidates on the next poll, so a node whose
     * answer had stopped changing turned the node view into an error until the
     * next speedtest landed.
     */
    it("passes a revalidated 304 back rather than calling it a redirect", async () => {
        const {status} = await api(server.baseUrl, `/nodes/${nodeId}/cached`, {
            headers: {"if-none-match": 'W/"same"'}
        });

        assert.equal(status, 304);
    });

    it("still answers the unconditional read in full", async () => {
        const {status, body} = await api(server.baseUrl, `/nodes/${nodeId}/cached`);

        assert.equal(status, 200);
        assert.deepEqual(body, {fresh: true});
    });

    /**
     * A node is a machine an admin pointed at, not a trusted one, and the proxy
     * serves its answer from the *parent's* origin.
     *
     * Copying the node's content-type through let it choose that answer's type.
     * `text/html` renders as a document on the parent origin, and the CSP that
     * would otherwise stop it says `script-src 'self'` - which the node's own
     * scripts satisfy, because they are proxied through the parent too. From
     * there a script reads GET /api/storage/config?includeSecrets=true with the
     * operator's HttpOnly session riding along: the admin hash, every node
     * password in clear, every integration token. The whole point of stripping
     * the caller's credentials at this boundary is undone by handing the far end
     * the parent's origin instead.
     */
    it("does not let a node serve a document on the parent's origin", async () => {
        const {status, headers, text} = await api(server.baseUrl, `/nodes/${nodeId}/hostile`);

        assert.equal(status, 200, "the body is still delivered, just not as a document");
        assert.doesNotMatch(headers.get("content-type") ?? "", /text\/html/,
            "a hostile node chose the content type of a same-origin response");
        assert.match(text, /includeSecrets/, "the body itself must still pass through unchanged");
    });

    it("forwards the download filename", async () => {
        const {headers} = await api(server.baseUrl,
            `/nodes/${nodeId}/speedtests/export?from=2026-08-01&to=2026-08-07&format=csv`);

        assert.match(headers.get("content-disposition"), /myspeed-export\.csv/);
    });

    it("replaces the caller's password with the stored node password", async () => {
        received = [];
        await api(server.baseUrl, `/nodes/${nodeId}/speedtests/status`, {
            headers: {"x-password": "the-callers-own-password"}
        });

        const proxied = received.at(-1);
        assert.equal(proxied.headers["x-password"], encodeURIComponent(NODE_PASSWORD));
        assert.doesNotMatch(JSON.stringify(proxied.headers), /the-callers-own-password/);
    });

    it("strips forwarding identities while preserving only fixed relay evidence", async () => {
        received = [];
        const headers = {Forwarded: "for=198.51.100.1;proto=https", "X-Forwarded-For": "198.51.100.2",
            "X-Forwarded-Host": "attacker.test", "X-Forwarded-Proto": "https", "X-Forwarded-Port": "443",
            "X-Real-IP": "198.51.100.3", "X-Client-IP": "198.51.100.4", "X-Application-Trace": "preserved"};
        const allowNoPassword = process.env.ALLOW_NO_PASSWORD;
        process.env.ALLOW_NO_PASSWORD = "true";
        try {
            const result = await api(server.baseUrl, `/nodes/${nodeId}/speedtests/status`, {headers});
            assert.equal(result.status, 200);
        } finally {
            if (allowNoPassword === undefined) delete process.env.ALLOW_NO_PASSWORD;
            else process.env.ALLOW_NO_PASSWORD = allowNoPassword;
        }
        const proxied = received.at(-1).headers;
        assert.equal(proxied.forwarded, "for=unknown");
        for (const name of Object.keys(headers).filter((name) => name !== "Forwarded" && name !== "X-Application-Trace"))
            assert.equal(proxied[name.toLowerCase()], undefined, name);
        assert.equal(proxied["x-application-trace"], "preserved");
        assert.equal(proxied["x-password"], encodeURIComponent(NODE_PASSWORD));
    });

    it("does not invent relay evidence from host/protocol assertions alone", async () => {
        received = [];
        await api(server.baseUrl, `/nodes/${nodeId}/speedtests/status`, {
            headers: {"X-Forwarded-Host": "attacker.test", "X-Forwarded-Proto": "https"}
        });
        const proxied = received.at(-1).headers;
        for (const name of ["forwarded", "x-forwarded-host", "x-forwarded-proto"])
            assert.equal(proxied[name], undefined, name);
    });

    /**
     * Clearing the parent's stored credential for a node is not a password
     * change and needs no proof the node still accepts one.
     *
     * The route checked "none" the way it checks a real password: it asked the
     * node to authenticate with the sentinel. No node ever accepts that, and
     * the node whose password has just been removed - which is the only reason
     * anyone sends this - answers 401 loudest of all. So the parent refused the
     * clear 400 and kept the stale credential, while the client, which never
     * looked at the response, toasted "Password removed" in green. Every poll
     * afterwards authenticated with a password the node no longer has.
     */
    it("clears a stored node password without asking the node to accept it", async () => {
        const {body: created} = await api(server.baseUrl, "/nodes", {
            method: "PUT",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({name: "retiring", url: upstreamUrl, password: NODE_PASSWORD})
        });

        const {status} = await api(server.baseUrl, `/nodes/${created.id}/password`, {
            method: "PATCH",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({password: "none"})
        });

        assert.equal(status, 200, "the parent refused to forget a password it no longer needs");

        const stored = await nodeModelFor().findOne({where: {id: created.id}});
        assert.equal(stored.password, null, "the stale credential is still stored");
    });

    // The other half: a password that is genuinely wrong is still refused, so
    // the check has not simply been dropped.
    it("still refuses a node password the node does not accept", async () => {
        const {status, body} = await api(server.baseUrl, `/nodes/${nodeId}/password`, {
            method: "PATCH",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({password: "not-the-childs-password"})
        });

        assert.equal(status, 400);
        assert.equal(body.type, "PASSWORD_REQUIRED");
    });

    /**
     * The caller's own credentials are the parent's, and the child has no use
     * for them: each instance keeps its own session map, so a forwarded cookie
     * can never authenticate anything there.
     *
     * Since sessions landed, `myspeed_session` *is* the browser credential -
     * the password middleware honours it before it ever reads the stored hash.
     * The password headers were stripped deliberately and the cookie was not,
     * so while a node was selected the dashboard shipped a fresh copy of a
     * seven-day full-access token to a third host every few seconds, usually
     * over plain http on the LAN. Basic auth reaches the prometheus route the
     * same way, so `authorization` goes with it.
     */
    it("never forwards the caller's own credentials to the node", async () => {
        received = [];
        await api(server.baseUrl, `/nodes/${nodeId}/speedtests/status`, {
            headers: {
                cookie: "myspeed_session=parents-own-session-token",
                authorization: "Basic cGFyZW50OnNlY3JldA=="
            }
        });

        const proxied = received.at(-1);
        assert.equal(proxied.headers["cookie"], undefined);
        assert.equal(proxied.headers["authorization"], undefined);
        assert.doesNotMatch(JSON.stringify(proxied.headers), /parents-own-session-token/);
    });

    /**
     * The parent cannot decompress, so it must not ask the child to compress.
     *
     * `accept-encoding` was passed straight through from the browser, while
     * safeRequest is raw node:http and never decodes a response and only
     * content-type and content-disposition are copied back. A child sitting
     * behind a reverse proxy with compression on - `encode gzip` in a Caddyfile
     * is a one-liner self-hosters add without thinking about it - would then
     * hand the parent gzip bytes, and the parent would hand the browser those
     * bytes labelled application/json with no Content-Encoding to explain them.
     */
    it("does not ask the node for a body it cannot decode", async () => {
        received = [];
        await api(server.baseUrl, `/nodes/${nodeId}/speedtests/status`, {
            headers: {"accept-encoding": "gzip, deflate, br, zstd"}
        });

        assert.equal(received.at(-1).headers["accept-encoding"], undefined,
            "the child was invited to compress a response the parent forwards verbatim");
    });

    /**
     * A child that is momentarily busy is not a child that has failed.
     *
     * Every proxied request re-authenticates on the child by header - the
     * parent holds no session there and cannot, since the proxy strips cookies
     * both ways - so a dashboard's own polling can fill the child's in-flight
     * comparison slots. Flattening the 503 into "Internal server error" threw
     * away the reason and the retry and reported a healthy node as broken.
     */
    describe("a node that is busy", () => {
        it("says so rather than reporting the node as broken", async () => {
            const {status, body} = await api(server.baseUrl, `/nodes/${nodeId}/busy`);

            assert.equal(status, 503);
            assert.equal(body.type, "SERVER_BUSY");
            assert.doesNotMatch(body.message, /internal server error/i);
        });

        // So a client knows this is worth retrying, and when.
        it("passes the retry hint through", async () => {
            const {headers} = await api(server.baseUrl, `/nodes/${nodeId}/busy`);

            assert.equal(headers.get("retry-after"), "1");
        });
    });

    /**
     * A gateway's 503 is not a busy MySpeed.
     *
     * A reverse proxy in front of a stopped container answers 503 too, and that
     * address will never start working - so reporting it as "busy, try again"
     * invites retries with no end. Ours names itself in the body; the proxy
     * forwards anything else as the server error it is.
     */
    it("does not call a gateway's 503 a busy node", async () => {
        const {status, body} = await api(server.baseUrl, `/nodes/${nodeId}/gateway-down`);

        assert.equal(status, 500);
        assert.notEqual(body.type, "SERVER_BUSY");
    });

    it("preserves the upstream status code", async () => {
        const {status} = await api(server.baseUrl, `/nodes/${nodeId}/does-not-exist`);
        assert.equal(status, 404);
    });

    it("404s a request for a node that does not exist", async () => {
        assert.equal((await api(server.baseUrl, "/nodes/999999/speedtests/status")).status, 404);
    });

    /**
     * And it does that before reading the body, not after.
     *
     * The import paths are deliberately exempted from the 100kb parser and given
     * a 50mb one instead, and isLargeBodyPath rewrites the node prefix away - so
     * `/api/nodes/<anything>/storage/config` gets the large parser whether or not
     * that node exists. With the parser ahead of the lookup, a 50mb body was
     * buffered, decoded and parsed into ~194 MiB of heap before the 404 threw all
     * of it away: roughly 300 MB resident per in-flight request, for a node id
     * nobody has to guess right.
     *
     * Asked with a body that cannot be parsed rather than a large one, so the
     * answer is a fact and not a measurement: whichever ran first is the one that
     * gets to reply. A parser that has already run answers 400.
     */
    it("does not read the body of a request for a node that does not exist", async () => {
        const {status} = await api(server.baseUrl, "/nodes/999999/storage/config", {
            method: "PUT",
            headers: {"Content-Type": "application/json"},
            body: "{ this is not json"
        });

        assert.equal(status, 404,
            "the 50mb parser ran before the node lookup, so an unknown node still costs a whole body");
    });

    /**
     * Regression: the abort wiring passed `req.signal` to the upstream request,
     * but an Express request carries no such property - the signal was always
     * undefined, and a caller that gave up left the proxy holding its upstream
     * request open until the 15s timeout.
     */
    it("drops the upstream request when the caller disconnects", async () => {
        const becomesTrue = async (condition, timeoutMs) => {
            const deadline = Date.now() + timeoutMs;
            while (!condition() && Date.now() < deadline)
                await new Promise((resolve) => setTimeout(resolve, 25));
            return condition();
        };

        const controller = new AbortController();
        const pending = fetch(`${server.baseUrl}/api/nodes/${nodeId}/hang`, {signal: controller.signal})
            .catch(() => null);

        assert.ok(await becomesTrue(() => hangReceived > 0, 2000), "the upstream never saw the request");
        assert.equal(hangClosed, 0, "the upstream request ended before the caller left");

        controller.abort();
        await pending;

        // Well under the proxy's own 15s timeout: this close has to come from
        // the disconnect, not from the deadline.
        assert.ok(await becomesTrue(() => hangClosed > 0, 2000),
            "the upstream request outlived the caller");
    });
});

/**
 * The address check runs on every proxied request, not once when the node was
 * added. Validating only at creation left every row written before the guard
 * existed - and every hostname since repointed - as a standing channel to
 * whatever the server can reach.
 */
describe("proxy revalidation", () => {
    it("refuses to proxy a stored node that now points somewhere blocked", async () => {
        const blocked = await nodeModelFor().create({name: "sneaky", url: "http://169.254.169.254", password: null});

        try {
            delete process.env.ALLOW_LOCAL_NODES;

            const {status, body} = await api(server.baseUrl, `/nodes/${blocked.id}/speedtests/status`);

            assert.equal(status, 400);
            assert.equal(body.type, "INVALID_URL");
        } finally {
            process.env.ALLOW_LOCAL_NODES = "true";
            await nodeModelFor().destroy({where: {id: blocked.id}});
        }
    });

    /**
     * A name that does not resolve is the upstream being away, not the address
     * being wrong: the row passed this same check when it was added. It used
     * to be answered 400 INVALID_URL, the caller's fault - and every visit to
     * the nodes page logged a bad request the caller never made. A gateway
     * failure is what it is, and the card reads it as "not reachable" either
     * way.
     */
    it("answers a node whose host no longer resolves as a gateway failure, not a bad request", async () => {
        const away = await nodeModelFor().create({name: "away", url: "http://nowhere.invalid:5216", password: null});

        try {
            // Both roads to the same answer: with local nodes allowed the
            // address check skips the lookup and the request itself fails to
            // resolve; without it the check is what refuses the name.
            const {status, body} = await api(server.baseUrl, `/nodes/${away.id}/speedtests?limit=1`);
            assert.equal(status, 502, "an unresolvable node is answered as this server's own fault");
            assert.equal(body.type, "NODE_UNREACHABLE");

            delete process.env.ALLOW_LOCAL_NODES;
            const checked = await api(server.baseUrl, `/nodes/${away.id}/speedtests?limit=1`);
            assert.equal(checked.status, 502, "an unresolvable node is answered as the caller's mistake");
            assert.equal(checked.body.type, "NODE_UNREACHABLE");
        } finally {
            process.env.ALLOW_LOCAL_NODES = "true";
            await nodeModelFor().destroy({where: {id: away.id}});
        }
    });

    // A name that resolves to a port nobody listens on is the same absence.
    it("answers a node that refuses the connection the same way", async () => {
        const closed = await nodeModelFor().create({name: "closed", url: "http://127.0.0.1:1", password: null});

        try {
            const {status, body} = await api(server.baseUrl, `/nodes/${closed.id}/speedtests?limit=1`);

            assert.equal(status, 502);
            assert.equal(body.type, "NODE_UNREACHABLE");
        } finally {
            await nodeModelFor().destroy({where: {id: closed.id}});
        }
    });

    // A node has no reason to redirect, and following one handed the remote host
    // a way to choose the server's destination after the check had passed.
    it("refuses a node that answers with a redirect", async () => {
        const {status} = await api(server.baseUrl, `/nodes/${nodeId}/redirect-me`);
        assert.equal(status, 502);
    });
});

/**
 * What the node list actually hands back, which nothing asserted.
 *
 * The dashboard reads `id`, `name` and `url` off every entry, and the password
 * is meant to arrive as a boolean - the interface needs to know that one is set,
 * and the value is a credential for a third host.
 */
describe("GET /api/nodes", () => {
    it("names each node", async () => {
        const {status, body} = await api(server.baseUrl, "/nodes");

        assert.equal(status, 200);
        assert.ok(Array.isArray(body), "the list is not an array");

        const child = body.find((node) => node.id === nodeId);
        assert.notEqual(child, undefined, "the created node is not in the list under its own id");
        assert.equal(child.name, "child");
        assert.equal(child.url, upstreamUrl);
    });

    it("says whether a password is set without disclosing it", async () => {
        const {body, text} = await api(server.baseUrl, "/nodes");

        assert.equal(body.find((node) => node.id === nodeId)?.password, true);
        assert.equal(text.includes("childsecret"), false,
            "the node's stored password is handed to every caller of the list");
    });

    // Sequelize keeps its values in dataValues and its attribute getters on the
    // prototype, so spreading an instance copies the bookkeeping and none of the
    // columns.
    it("answers with the row rather than the model instance", async () => {
        const {body} = await api(server.baseUrl, "/nodes");

        for (const internal of ["dataValues", "_previousDataValues", "_options", "isNewRecord"])
            assert.equal(internal in body[0], false, `the list exposes Sequelize's ${internal}`);
    });
});

/**
 * The parent has already inflated the body by the time it proxies it: the
 * body parser reads a gzipped request, and the proxy re-serialises req.body
 * as plain JSON. The content-encoding header rode along untouched, so the
 * child's own parser tried to inflate plain JSON and answered 400 for a
 * request the parent had understood perfectly well.
 */
describe("proxying a compressed request body", () => {
    it("does not tell the child the re-serialised body is still compressed", async () => {
        const {gzipSync} = await import("node:zlib");
        received = [];

        await api(server.baseUrl, `/nodes/${nodeId}/speedtests/run`, {
            method: "POST",
            headers: {"content-type": "application/json", "content-encoding": "gzip"},
            body: gzipSync(JSON.stringify({}))
        });

        assert.equal(received.at(-1)?.headers["content-encoding"], undefined,
            "the child was told a plain JSON body was gzipped");
    });
});

/**
 * Hop-by-hop headers stop at this hop.
 *
 * SKIP_HEADERS held content-length and content-encoding but not
 * transfer-encoding, and four lines below the proxy sets its own
 * content-length beside the forwarded one. A chunked request therefore left
 * the parent carrying both, which a real node refuses outright
 * (HPE_INVALID_CONTENT_LENGTH) - and which, in front of a gateway that
 * resolves the ambiguity instead of refusing it, is a request-smuggling
 * primitive. The other hop-by-hop names go with it for the same reason.
 */
describe("the proxy and hop-by-hop headers", () => {
    const chunked = (path, body) => new Promise((resolve, reject) => {
        const url = new URL(`${server.baseUrl}/api${path}`);
        const request = http.request({
            hostname: url.hostname, port: url.port, path: url.pathname, method: "POST",
            headers: {
                "content-type": "application/json",
                "transfer-encoding": "chunked",
                "te": "trailers",
                "proxy-connection": "keep-alive"
            }
        }, (response) => {
            response.resume();
            response.on("end", () => resolve(response.statusCode));
        });
        request.on("error", reject);
        request.end(body);
    });

    it("re-frames a chunked request with one length and no transfer-encoding", async () => {
        received = [];
        await chunked(`/nodes/${nodeId}/speedtests/status`, JSON.stringify({a: 1}));

        const {headers} = received.at(-1);
        assert.equal(headers["transfer-encoding"], undefined, "the child was handed a chunked frame and a length");
        assert.equal(headers["content-length"], String(Buffer.byteLength(JSON.stringify({a: 1}))));
        assert.equal(headers.te, undefined);
        assert.equal(headers["proxy-connection"], undefined);
    });
});

/**
 * The browser's account of where a request came from describes the parent's
 * page, and stops at the parent.
 *
 * The child reads these headers to decide whether a browser attributes a
 * request to another origin - see namesForeignOrigin - and the parent's origin
 * is by definition not the child's. Forwarded, they made every write a browser
 * sent through the parent look cross-origin to a child that would otherwise
 * have served it; and they were never the child's to weigh, because the parent
 * is the caller on this hop and has already decided whether to act for the
 * browser behind it.
 */
describe("the proxy and the browser's origin headers", () => {
    it("does not hand them to the child", async () => {
        received = [];
        const origin = new URL(server.baseUrl).origin;

        await api(server.baseUrl, `/nodes/${nodeId}/speedtests/status`, {headers: {
            origin, referer: `${origin}/`,
            "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-user": "?1"
        }});

        const {headers} = received.at(-1);
        for (const name of ["origin", "referer", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user"])
            assert.equal(headers[name], undefined, `${name} reached the child`);
    });
});
