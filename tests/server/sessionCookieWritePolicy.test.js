import assert from "node:assert/strict";
import {it} from "node:test";
import * as cookies from "../../server/util/cookies.js";
const values = (method, headers) => cookies.readCookies({
    method, socket: {encrypted: true}, headers: {host: "instance.test", cookie: "myspeed_session=placeholder", ...headers}
}, "myspeed_session");
it("selects session credentials for own-origin writes and ordinary reads only", () => {
    assert.deepEqual(values("PATCH", {"sec-fetch-site": "same-origin"}), ["placeholder"]);
    for (const classification of ["same-site", "cross-site"])
        assert.deepEqual(values("PATCH", {"sec-fetch-site": classification}), []);
    assert.deepEqual(values("GET", {"sec-fetch-site": "same-site"}), ["placeholder"]);
});
it("uses the origin fallback for older browsers and allows ordinary non-browser clients", () => {
    assert.deepEqual(values("PATCH", {origin: "https://instance.test"}), ["placeholder"]);
    assert.deepEqual(values("PATCH", {origin: "null"}), []);
    assert.deepEqual(values("PATCH", {}), ["placeholder"]);
});

it("does not change how non-session cookies are parsed", () => {
    assert.deepEqual(cookies.readCookies({method: "PATCH", headers: {
        cookie: "theme=dark", "sec-fetch-site": "same-site"
    }}, "theme"), ["dark"]);
});

// Pure request metadata only: no network and no usable credentials.
const metadata = ({origin, host = "instance.test", tls = true, trust = false, forwarded = {}}) => ({
    method: "PATCH",
    socket: {encrypted: tls, remoteAddress: "192.0.2.10"},
    app: {get: key => key === "trust proxy fn" && ((peer, hop) => trust && peer === "192.0.2.10" && hop === 0)},
    headers: {host, origin, cookie: "myspeed_session=placeholder", ...forwarded}
});
const acceptsMetadata = input => cookies.readCookies(metadata(input), "myspeed_session").length > 0;

it("canonically compares the full HTTP(S) origin when Fetch Metadata is unavailable", () => {
    assert.equal(acceptsMetadata({origin: "https://INSTANCE.TEST:443"}), true);
    assert.equal(acceptsMetadata({origin: "https://instance.test", host: "instance.test:443"}), true);
    assert.equal(acceptsMetadata({origin: "http://instance.test:80", tls: false}), true);
    assert.equal(acceptsMetadata({origin: "https://[::1]:443", host: "[::1]"}), true);
    assert.equal(acceptsMetadata({origin: "http://instance.test"}), false);
    for (const invalid of ["https://instance.test/", "https://instance.test?view", "https://instance.test#section",
        "https://user@instance.test", "ftp://instance.test", "https://instance.test\n", "", "null", ["https://instance.test"]])
        assert.equal(acceptsMetadata({origin: invalid}), false, String(invalid));
});

it("only admits the configured immediate proxy's single unambiguous external origin", () => {
    const proxy = {origin: "https://public.test", host: "upstream:9000", tls: false,
        forwarded: {"x-forwarded-host": "PUBLIC.test:443", "x-forwarded-proto": "https"}};
    assert.equal(acceptsMetadata({...proxy, trust: true}), true);
    assert.equal(acceptsMetadata(proxy), false);
    assert.equal(acceptsMetadata({...proxy, trust: true, origin: "http://upstream:9000"}), false);
    for (const forwarded of [
        {"x-forwarded-host": "public.test,upstream", "x-forwarded-proto": "https"},
        {"x-forwarded-host": "public.test", "x-forwarded-proto": ["https"]},
        {"x-forwarded-host": "public.test", "x-forwarded-proto": "https,http"},
        {"x-forwarded-host": "public.test", "x-forwarded-proto": "file"}
    ])
        assert.equal(acceptsMetadata({...proxy, trust: true, forwarded}), false);
    assert.equal(acceptsMetadata({origin: "https://instance.test", forwarded: proxy.forwarded}), true);
});

it("rejects malformed or unknown Fetch Metadata rather than falling back", () => {
    for (const site of ["", "unclassified", ["same-origin"]])
        assert.deepEqual(values("PATCH", {"sec-fetch-site": site, origin: "https://instance.test"}), []);
});
