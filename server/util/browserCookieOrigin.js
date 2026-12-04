import { isCrossSiteWrite } from "./trustedProxyAuth.js";

// Check the serialized origin, not merely the hostname, on browsers that
// supply Origin but not Fetch Metadata. URL alone also accepts paths, user
// information and other URL spellings that an Origin header must not contain.
const AUTHORITY = /^(?:[a-z0-9._-]+|\[[a-f0-9:.]+\])(?::[0-9]+)?$/i;
const HTTP_SCHEME = /^(?:http|https)$/i;

const canonicalOrigin = (scheme, authority) => {
    if (typeof scheme !== "string" || scheme.trim() !== scheme || !HTTP_SCHEME.test(scheme)
        || typeof authority !== "string" || authority.trim() !== authority || !AUTHORITY.test(authority))
        return null;
    try { return new URL(`${scheme}://${authority}`).origin; }
    catch { return null; }
};

const serializedOrigin = (value) => {
    if (typeof value !== "string" || value.trim() !== value) return null;
    const split = value.indexOf("://");
    if (split < 0) return null;
    return canonicalOrigin(value.slice(0, split), value.slice(split + 3));
};

export const cookieOriginMatches = (req, origin) => {
    const expected = serializedOrigin(origin);
    if (expected === null) return false;

    const headers = req.headers ?? {};
    const peer = req.socket?.remoteAddress;
    const trust = req.app?.get?.("trust proxy fn");
    // Express compiles the operator's TRUST_PROXY setting. Test this specific
    // socket at hop zero: merely having any proxy configured isn't sufficient.
    const forwarded = typeof peer === "string" && typeof trust === "function" && trust(peer, 0);
    const scheme = forwarded && headers["x-forwarded-proto"] !== undefined
        ? headers["x-forwarded-proto"] : req.socket?.encrypted ? "https" : "http";
    const host = forwarded && headers["x-forwarded-host"] !== undefined
        ? headers["x-forwarded-host"] : headers.host;

    // A chain or malformed forwarded value is not a single browser origin.
    // With the proxy's external origin present, do not also admit the upstream.
    return expected === canonicalOrigin(scheme, host);
};

export const isForeignSessionWrite = req => isCrossSiteWrite(req, cookieOriginMatches);
