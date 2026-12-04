import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {statisticsRequest} from "../../client/src/common/utils/StatisticsRequest.js";
import {jsonRequest} from "../../client/src/common/utils/RequestUtil.js";

const PATH = "/speedtests/statistics/?range=all";
const HEADER_TIMEOUT_MS = 10000;
const OK = 200;
const BAD_GATEWAY = 502;
const result = {count: 3};
const encode = new TextEncoder();

const useFallback = (t) => {
    const native = Object.getOwnPropertyDescriptor(AbortSignal, "any");
    if (!native) return;
    Object.defineProperty(AbortSignal, "any", {...native, value: undefined});
    t.after(() => Object.defineProperty(AbortSignal, "any", native));
};

/** Genuine response stream, held after headers; no socket or outside service. */
const holdBody = (t, status) => {
    let source, transport, cancelled = false;
    const reading = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", async (_url, {signal}) => {
        transport = signal;
        const response = new Response(new ReadableStream({start: controller => { source = controller; }}), {status});
        const abort = () => {
            cancelled = true;
            source.error(transport.reason);
        };
        transport.addEventListener("abort", abort, {once: true});
        const read = response.json.bind(response);
        response.json = () => {
            reading.resolve();
            return read().finally(() => transport.removeEventListener("abort", abort));
        };
        return response;
    });
    return {
        reading: reading.promise,
        finish: (data) => {
            if (cancelled) return;
            source.enqueue(encode.encode(JSON.stringify(data)));
            source.close();
        },
        aborted: () => transport.aborted,
        cancelled: () => cancelled
    };
};

describe("statistics response body cancellation", () => {
    for (const [mode, fallback] of [["fallback", true], ["native composition", false]]) {
        for (const [status, kind] of [[OK, "successful"], [BAD_GATEWAY, "unhinted error"]]) {
            it(`cancels the ${kind} body after headers using ${mode}`, async (t) => {
                if (fallback) useFallback(t);
                const controller = new AbortController();
                const body = holdBody(t, status);
                const discarded = new DOMException("Statistics selection changed", "AbortError");
                const work = statisticsRequest(PATH, {node: 3, signal: controller.signal})
                    .then(value => ({value}), error => ({error}));
                await body.reading;
                controller.abort(discarded);
                const cancelled = body.cancelled();
                // Discarding the fixture must still settle it on a RED build
                // whose transport never learned of the caller cancellation.
                body.finish(result);
                const outcome = await work;
                assert.equal(cancelled, true);
                assert.equal(body.aborted(), true);
                assert.equal(outcome.error, discarded);
            });
        }
    }

    it("also cancels the statistics page's recent-tests JSON body on the fallback", async (t) => {
        useFallback(t);
        const controller = new AbortController();
        const body = holdBody(t, OK);
        const work = jsonRequest("/speedtests?limit=2", {}, {node: 3, signal: controller.signal})
            .then(value => ({value}), error => ({error}));
        await body.reading;
        controller.abort();
        const cancelled = body.cancelled();
        body.finish([]);
        const outcome = await work;
        assert.equal(cancelled, true);
        assert.equal(outcome.error, controller.signal.reason);
    });

    it("clears only the header timer, then detaches the fallback after the body settles", async (t) => {
        useFallback(t);
        t.mock.timers.enable({apis: ["setTimeout"]});
        const controller = new AbortController();
        const remove = t.mock.method(controller.signal, "removeEventListener");
        const body = holdBody(t, OK);
        const work = statisticsRequest(PATH, {node: 3, signal: controller.signal});
        await body.reading;
        const removedAtHeaders = remove.mock.callCount();
        t.mock.timers.tick(HEADER_TIMEOUT_MS);
        body.finish(result);
        assert.deepEqual(await work, result);
        assert.equal(removedAtHeaders, 0);
        assert.equal(remove.mock.callCount(), 1);
        controller.abort();
        assert.equal(body.aborted(), false);
    });

    it("detaches the fallback on a completed error body", async (t) => {
        useFallback(t);
        const controller = new AbortController();
        const remove = t.mock.method(controller.signal, "removeEventListener");
        const body = holdBody(t, BAD_GATEWAY);
        const work = statisticsRequest(PATH, {node: 3, signal: controller.signal});
        const rejected = assert.rejects(work, {status: BAD_GATEWAY, message: "Temporary fixture failure"});
        await body.reading;
        const removedAtHeaders = remove.mock.callCount();
        body.finish({message: "Temporary fixture failure"});
        await rejected;
        assert.equal(removedAtHeaders, 0);
        assert.equal(remove.mock.callCount(), 1);
        controller.abort();
        assert.equal(body.aborted(), false);
    });
});
