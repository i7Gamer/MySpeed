import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Teaches node the "@/" alias that vite.config.mjs gives the client.
 *
 * Client utilities import each other through it, so without this a test could
 * only reach the handful of modules that happen to import nothing. Note that it
 * resolves paths only - node still cannot parse JSX, so this reaches plain
 * modules, not components.
 */
const CLIENT_SRC = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "client", "src");

const APP_TIMER = new URL("../../server/tasks/timer.js", import.meta.url);
const requireFromTimer = createRequire(APP_TIMER);
const OWNED_SCHEDULE = new URL("../integration/helpers/ownedSchedule.js", import.meta.url).href;

const CANDIDATES = ["", ".js", ".mjs", ".jsx", ".json", "/index.js", "/index.jsx"];

const firstExisting = (base) => {
    for (const suffix of CANDIDATES) {
        const candidate = base + suffix;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
};

// Stands in for a file inside the client package, so a retried lookup searches
// client/node_modules rather than the repository root's.
const CLIENT_PARENT = pathToFileURL(path.join(CLIENT_SRC, "index.js")).href;

const isBare = (specifier) => !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.includes("://");

const isRelative = (specifier) => specifier.startsWith("./") || specifier.startsWith("../");

export async function resolve(specifier, context, next) {
    if (specifier.startsWith("@/")) {
        const resolved = firstExisting(path.join(CLIENT_SRC, specifier.slice(2)));

        // Left to node when nothing matches, so the failure names the real
        // specifier instead of a path this hook invented.
        if (resolved) return next(pathToFileURL(resolved).href, context);
        return next(specifier, context);
    }

    try {
        const resolved = await next(specifier, context);

        // Node links static imports before bootServer can run. Intercept only
        // the timer's real dependency, not other users of the shared registry.
        if (context.parentURL === APP_TIMER.href && specifier === "node-schedule"
            && resolved.url === pathToFileURL(requireFromTimer.resolve(specifier)).href)
            return next(OWNED_SCHEDULE, context);

        return resolved;
    } catch (error) {
        // A directory - "./components/Pagination", meaning its index file - is
        // refused with a code of its own rather than as not found, and wants
        // the same candidates as an extensionless path.
        if (error?.code !== "ERR_MODULE_NOT_FOUND" && error?.code !== "ERR_UNSUPPORTED_DIR_IMPORT")
            throw error;

        // The client keeps its own node_modules, but a test for client code
        // lives under tests/, so node looks for its dependencies in the root
        // package and does not find them. Retry as if the import had come from
        // inside the client.
        if (isBare(specifier)) return next(specifier, {...context, parentURL: CLIENT_PARENT});

        // A component imports its neighbours the way the bundler lets it -
        // "../Dropdown/DropdownComponent", no extension - and node's own
        // resolver wants one on a relative path. The same candidates the alias
        // gets, for the same reason: this is what vite would have found.
        if (isRelative(specifier) && context.parentURL) {
            const resolved = firstExisting(path.join(path.dirname(fileURLToPath(context.parentURL)), specifier));
            if (resolved) return next(pathToFileURL(resolved).href, context);
        }

        throw error;
    }
}
