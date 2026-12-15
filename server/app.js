import express from 'express';
import path from 'node:path';
import fs from 'node:fs';

// Must run before anything imports the database, which resolves its file
// relative to the working directory.
import './util/createFolders.js';

import errorMiddleware from './middlewares/error.js';
import securityHeaders from './middlewares/securityHeaders.js';
import { basePath, stripBasePath } from './middlewares/basePath.js';
import httpsRedirect from './middlewares/httpsRedirect.js';
import rejectBrotliBody from './middlewares/rejectBrotliBody.js';
import { createRateLimit, resetRouteLimits } from './middlewares/rateLimit.js';
import { parseTrustProxy } from './util/trustProxy.js';
import configRoutes from './routes/config.js';
import sessionRoutes from './routes/session.js';
import speedtestsRoutes from './routes/speedtests.js';
import targetsRoutes from './routes/targets.js';
import systemRoutes from './routes/system.js';
import storageRoutes, { isLargeBodyPath } from './routes/storage.js';
import { isAssetPath } from './util/staticAssets.js';
import { withBasePathMeta } from './util/indexMeta.js';
import recommendationsRoutes from './routes/recommendations.js';
import nodesRoutes from './routes/nodes.js';
import integrationsRoutes from './routes/integrations.js';
import prometheusRoutes from './routes/prometheus.js';
import opengraphRoutes from './routes/opengraph.js';
import badgeRoutes from './routes/badge.js';
import healthRoutes from './routes/health.js';
import tokensRoutes from './routes/tokens.js';

/**
 * The HTTP layer on its own: routing, middleware and client delivery.
 *
 * Deliberately free of runtime side effects - it opens no ports, starts no
 * timers, downloads nothing and reaches no network. Everything that does live
 * in index.js, which keeps this module importable by tests.
 */
// Enough for every request the UI makes. The two import endpoints opt back into
// a large body themselves, behind their own authentication. It used to be 50mb
// for everything, applied before any password check ran, so an anonymous caller
// could make the server buffer and parse 50mb of JSON at will.
const JSON_BODY_LIMIT = '100kb';

const RATE_LIMIT_WINDOW_MS = 60000;

// Generous: the dashboard polls for new tests every five seconds and several
// tabs may be open. This is a backstop against a stranger monopolising the
// instance, not a quota.
const API_REQUESTS_PER_MINUTE = 300;

// Rendering the OpenGraph PNG runs a database query, a satori layout pass and a
// resvg rasterisation, and the range export can walk a year of rows. Both are
// deliberate one-off actions - a download, a link being unfurled - so twenty a
// minute is well clear of ordinary use.
const EXPENSIVE_REQUESTS_PER_MINUTE = 20;

/**
 * The statistics aggregation reads every row in the range, with no limit on the
 * query at all: "all time" on a year of five-minute tests is around a hundred
 * thousand rows materialised per call, and on a demo the password middleware
 * admits everyone. It sat behind the 300/min backstop alone while /export, which
 * reads the same rows to answer the same page, sat behind 20.
 *
 * Its own number rather than the expensive one, because it is not the same kind
 * of request. Export is a download somebody clicks; this is what the statistics
 * page reads, and it re-reads on every timeframe and range change - so twenty a
 * minute is a limit an interested reader can reach by clicking around, and being
 * told to slow down for using the page is worse than the load it saves. Sixty is
 * a request a second sustained, which no one does by hand and which still cuts
 * the worst case by five.
 */
const STATISTICS_REQUESTS_PER_MINUTE = 60;

// A scrape every fifteen seconds is four a minute.
const METRICS_REQUESTS_PER_MINUTE = 60;

// The probe must answer regardless of how the instance is locked down, and a
// container healthcheck must never be throttled out of existence - but it is
// the one unauthenticated door that reaches the database on every request,
// and it sat outside every limit. Ten a second is two hundred times a
// thirty-second healthcheck and still a ceiling for a stranger.
const HEALTH_REQUESTS_PER_MINUTE = 600;

const devModeHtmlPath = path.join(process.cwd(), 'server', 'templates', 'env.html');
const devModeHtml = fs.existsSync(devModeHtmlPath) ? fs.readFileSync(devModeHtmlPath, 'utf-8') : '';

let embeddedClient = null;
try {
    embeddedClient = await import('./clientEmbed.js');
} catch {
    // Generated only for the compiled binary, so running from source is the
    // ordinary case rather than a failure - the static handler falls back to
    // serving ./build from the working directory.
}

const app = express();

app.disable('x-powered-by');

// Opt-in, and only the operator knows the answer: see util/trustProxy.js. It has
// to be set before anything reads req.ip, which both rate limiters and the
// password throttle do.
const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
if (trustProxy !== undefined) app.set('trust proxy', trustProxy);

/*
 * Before everything, so that every route, guard, limiter and body-size decision
 * below reads the path it was written for rather than one carrying a proxy's
 * prefix - upstream #771. Unset, this is a no-op and nothing downstream can tell
 * it is there.
 */
app.use(stripBasePath(basePath()));

app.use(httpsRedirect());
app.use(securityHeaders());

// Ahead of every body parser, including the import routes' own.
app.use(rejectBrotliBody());

// body-parser marks the request as read, so whichever parser runs first wins.
// The import routes are skipped here and parse their own body after their
// password check, which is what keeps the large limit behind authentication.
const smallJsonBody = express.json({ limit: JSON_BODY_LIMIT });

app.use((req, res, next) => isLargeBodyPath(req.path) ? next() : smallJsonBody(req, res, next));

/**
 * Every limiter this module builds, so a test can put them back as they were.
 *
 * A rate limiter measured by a suite is measuring the wrong thing: the
 * integration files drive one endpoint dozens of times from one address in a few
 * seconds, which is not a shape any caller produces and not what the limit is
 * about. Without a way to clear them, adding a limit to a route silently turns
 * every test of that route into a test of the limiter.
 */
const rateLimiters = [];

const limited = (options) => {
    const middleware = createRateLimit({windowMs: RATE_LIMIT_WINDOW_MS, ...options});
    rateLimiters.push(middleware);
    return middleware;
};

export const resetRateLimits = () => {
    rateLimiters.forEach((limiter) => limiter.reset());
    resetRouteLimits();
};

// Mounted before the authenticated routes and behind its own, far looser
// limiter rather than the API's: the probe answers however the instance is
// locked down, and a healthcheck is never counted against the dashboard.
app.use("/api/health", limited({limit: HEALTH_REQUESTS_PER_MINUTE}), healthRoutes);

app.use("/api", limited({limit: API_REQUESTS_PER_MINUTE}));

const expensiveLimit = () => limited({limit: EXPENSIVE_REQUESTS_PER_MINUTE});

app.use("/api/opengraph", expensiveLimit());
app.use("/api/speedtests/export", expensiveLimit());
app.use("/api/speedtests/run", expensiveLimit());
/*
 * The heaviest family in the API, which sat behind the 300/min backstop alone
 * while lighter reads sat behind 20.
 *
 * Both sides of a merge drew the same conclusion at different widths - a cap
 * on /api/storage/tests/history for the whole-history downloads, and this one
 * for the family - and one mount has to win: nested limiters would take two
 * tickets per history request and quietly halve the allowance. The prefix
 * covers everything that made either cap right: the history downloads
 * (streamed now, but a full table walk per request all the same), the PUT
 * that restores a history and the DELETE that empties it, the 50 MB import
 * parses, and the factory reset. The dialog asks for its size once per open,
 * far under this ceiling.
 */
app.use("/api/storage", expensiveLimit());
// A node's own storage lives behind the proxy at /api/nodes/<id>/storage/...,
// which never starts with /api/storage - so the heaviest family in the API sat
// unmetered on the general 300/min backstop for every request routed through a
// node, where the same request made directly sat behind 20. Mounted before
// nodesRoutes below, or the router would answer the request first and this
// limiter would never run.
app.use("/api/nodes/:nodeId/storage", expensiveLimit());
app.use("/api/speedtests/statistics", limited({limit: STATISTICS_REQUESTS_PER_MINUTE}));
app.use("/api/prometheus", limited({limit: METRICS_REQUESTS_PER_MINUTE}));

app.use("/api/session", sessionRoutes);
app.use("/api/config", configRoutes);
app.use("/api/speedtests", speedtestsRoutes);
app.use("/api/targets", targetsRoutes);
app.use("/api/info", systemRoutes);
app.use("/api/storage", storageRoutes);
app.use("/api/recommendations", recommendationsRoutes);
app.use("/api/nodes", nodesRoutes);
app.use("/api/integrations", integrationsRoutes);
app.use("/api/prometheus", prometheusRoutes);
app.use("/api/tokens", tokensRoutes);
app.use('/api/opengraph', opengraphRoutes);
app.use('/api/badge', badgeRoutes);
/*
 * A plain prefix, and it has to stay one. `"/api*all"` needed the parameter to
 * capture something, so it did not match the bare `/api`: GET /api fell past it
 * into the SPA fallback below and came back as the dashboard with a 200, where
 * every other unmatched /api/... earns this JSON 404, and POST /api matched
 * nothing at all and got Express's own plain-text default. The string covers
 * /api and everything under it, and drops the mirror-image over-match the
 * pattern had at the other end - /apifoo is not an API path.
 *
 * Last, and nothing at /api after it: this answers everything below the prefix,
 * so a router mounted later is somewhere nothing can reach.
 */
app.use("/api", (req, res) => res.status(404).json({message: "Route not found"}));

let buildPath = path.join(process.cwd(), 'build');
let buildExists = fs.existsSync(buildPath);

// A dotted path that reached the fallback is a build asset that does not exist
// - see util/staticAssets.js - and index.html wearing its name is worse than a
// plain 404. The dev-mode branch below stays unguarded on purpose: it serves an
// instruction page, and there is no build whose assets could go missing.
const spaFallback = (serveIndex) => (req, res) => {
    if (isAssetPath(req.path)) return res.status(404).end();
    return serveIndex(req, res);
};

/**
 * index.html, with the one reference BASE_PATH cannot reach from the client
 * side - see util/indexMeta.js. Read once, because it changes when the build
 * does and the build does not change under a running server.
 *
 * Without a prefix nothing is rewritten and the file is sent as it always was,
 * by sendFile, keeping its caching and range handling. `index: false` on the
 * static handler is what puts the two of them on one path: static answers "/"
 * with index.html of its own accord, ahead of any fallback, so a prefixed
 * instance would have served the unrewritten file to exactly the crawler this
 * is for.
 */
const indexFor = (read) => {
    const prefix = basePath();
    if (!prefix) return null;

    /*
     * A page that could not be read hands the branch back to what it did
     * before, rather than taking the process down at import or serving an empty
     * body. A build directory with no index.html in it is a broken deployment
     * either way - but one that answers 404 can be looked at, and one that
     * cannot boot is a container in a restart loop.
     */
    let page;

    try {
        page = read();
    } catch {
        return null;
    }

    if (!page) return null;

    const rewritten = withBasePathMeta(page, prefix);
    return (req, res) => res.type('html').send(rewritten);
};

if (buildExists) {
    const indexPath = path.join(buildPath, 'index.html');
    const rewritten = indexFor(() => fs.readFileSync(indexPath, 'utf-8'));

    app.use(express.static(buildPath, {index: rewritten ? false : 'index.html'}));
    app.get('*all', spaFallback(rewritten ?? ((req, res) => res.sendFile(indexPath))));
} else if (embeddedClient) {
    const rewritten = indexFor(() => String(embeddedClient.readEmbeddedFile('/index.html') ?? ''));

    app.use(embeddedClient.createEmbeddedMiddleware());
    app.get('*all', spaFallback(rewritten ?? embeddedClient.createEmbeddedFallback()));
} else {
    app.get("*all", (req, res) => res.status(500).type('html').send(devModeHtml));
}

// Last, not first: an error handler only sees what is thrown downstream of
// where it is mounted. In front of the routers it caught the body parser and
// nothing else, so anything a route threw fell through to Express's default
// handler and came back as an HTML page with a stack trace in it.
app.use(errorMiddleware);

export default app;
