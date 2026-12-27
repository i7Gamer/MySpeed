import React, {useState, createContext, useContext, useEffect, useLayoutEffect, useCallback, useMemo, useRef} from "react";
import {useSearchParams} from "react-router-dom";
import {jsonRequest} from "@/common/utils/RequestUtil";
import {runJustFinished} from "@/common/utils/StatusUtil";
import {StatusContext} from "@/common/contexts/Status";
import {NodeContext} from "@/common/contexts/Node";
import {LOCAL_NODE} from "@/common/contexts/Node/nodeSelection";
import {ConfigContext} from "@/common/contexts/Config";
import {TargetsContext} from "@/common/contexts/Targets";
import {
    formatDateParam, rangeKey, rangeToParams, selectionFromParams, timeframeFromRange, timezoneParams
} from "@/common/utils/TimeframeUtil";
import {applyRefresh, mergeNewTests} from "./merge";
import {applyPage, cursorOf, removeTest} from "./paging";
import {reloadOnPermissionChange} from "./permission";

export const SpeedtestContext = createContext({});

// One page of the list, and the yardstick for whether another one exists: a
// short page is the last one. Written down once because the fetch and that
// judgement have to agree.
const PAGE_SIZE = 30;

// How long a page that failed to load waits before the list offers to try
// again. Long enough that a node which has gone quiet is not hammered, short
// enough that a scroll to the bottom does not look stuck.
const RETRY_AFTER_ERROR_MS = 3000;

// What the newest-test watch below holds before any status has answered.
// A value of its own because both of the obvious ones are already answers:
// null is an instance that holds no tests, and undefined is the key a node too
// old to report one leaves out. Read as "nothing recorded yet", either would
// refetch the whole page on the first poll of every visit.
const NO_STATUS_ANSWERED = Symbol("no status answered yet");

export const SpeedtestProvider = (props) => {
    const [speedtests, setSpeedtests] = useState([]);
    const [historyRevision, setHistoryRevision] = useState(0);
    const [loading, setLoading] = useState(false);
    /**
     * Why the first page is not on screen, when it is not.
     *
     * The list alone cannot say. A failed load writes the same empty answer an
     * empty instance does - no rows, no cursor, no further pages - and the only
     * word about the difference went to the console, so the overview reported
     * "there are currently no tests available" over an instance with years of
     * them. Any 500, dropped connection or ten second RequestUtil timeout on
     * the first `/speedtests?limit=30` was enough, and recovery was by chance:
     * changing the range, or leaving the tab and coming back.
     *
     * The rejection itself rather than a flag, so the page can show what the
     * server said instead of a sentence written here that describes none of the
     * reasons - the statistics page keeps its own for the same reason.
     */
    const [loadError, setLoadError] = useState(null);
    const [hasMore, setHasMore] = useState(true);
    // Where the next page starts: the last row's `created` and its id, because
    // that pair is what the list is ordered by. The id alone was the cursor
    // once, and on any instance restored from a backup - where id 1 is the
    // newest test - it asked for pages the list had already shown.
    const [cursor, setCursor] = useState(null);
    const loadingRef = useRef(false);

    /**
     * The list and the query as they are *now*, for the readers that decide
     * something with them rather than merely displaying them.
     *
     * Both were read out of the closure, and a callback here outlives the
     * render that made it in two ordinary ways. RunUtil awaits the status and
     * the run before calling updateTests(), so it holds a reference from before
     * whatever the reader did in between; and refreshTests is called while a
     * load it shares a generation with is still in flight, so its closure is one
     * render behind the failure that cleared the list.
     *
     * The list one was the sharper: applyRefresh asked "does this answer overlap
     * what is on screen" of rows that were no longer on screen, answered "merge"
     * where the truth was "replace", and put thirty rows back on top of the
     * cursor and hasMore the failure had reset - a full page under "No more
     * tests to load", with paging dead for the life of the page.
     *
     * For refreshTests alone. The two loads keep reading both out of their
     * closures, because their dependency lists make those current anyway - and
     * the range effect is keyed on loadInitialTests' identity, so taking
     * listQuery out of its dependencies would stop a range change reloading the
     * list at all. refreshTests is the one with no dependencies, by design: it
     * is held across awaits and re-read on every visibility change, and a stable
     * object there is what stops the two effects holding it re-subscribing on
     * every page.
     *
     * Assigned during render rather than in an effect: an effect runs after the
     * paint, and a refresh firing in that window would read the value it was
     * meant to replace.
     */
    const speedtestsRef = useRef(speedtests);
    const listQueryRef = useRef(null);
    // Bumped by every fresh query, so a response for one the user has moved on
    // from can tell that it is no longer wanted. See loadInitialTests.
    const requestGeneration = useRef(0);
    // Moved when a refresh replaces the whole list rather than growing it (see
    // refreshTests). A page load shares requestGeneration with the list it was
    // fetched for - the refresh reads that counter without bumping it - so this
    // second counter is what tells an in-flight page that the list beneath it is
    // gone, without disturbing the loads' ownership of the loading flags.
    const replaceGenerationRef = useRef(0);
    const lastLoadTimeRef = useRef(0);
    // The pending "try that page again" timer, so it can be cancelled when the
    // provider goes away rather than firing into an unmounted tree.
    const retryTimerRef = useRef(null);
    const [status] = useContext(StatusContext);
    const [, , currentNode] = useContext(NodeContext);
    const [config] = useContext(ConfigContext);
    const {selectedTarget} = useContext(TargetsContext);
    const wasRunningRef = useRef(status.running);
    // The newest test the last answered status named - see the refresh effect
    // below, which is the only thing that reads or writes it.
    const newestTestRef = useRef(NO_STATUS_ANSWERED);
    // The permission the rows in hand were fetched under. See permission.js.
    const fetchedUnderRef = useRef(undefined);

    /**
     * The overview's date picker, kept in the URL rather than in state here.
     *
     * The statistics page keeps its range in the URL so a view stays
     * bookmarkable and shareable; held in state, the overview's reset on every
     * reload and could not be linked to at all. One source of truth also means
     * the two cannot disagree about what the address bar says.
     *
     * All time is the default and carries no range at all - "everything" is the
     * absence of a bound rather than a very wide one - so the list behaves
     * exactly as it did until a range is chosen.
     */
    const [searchParams, setSearchParams] = useSearchParams();
    // The range keys only. This provider sits above the router outlet, so it is
    // alive on every page: keyed on the whole search string, every timeframe
    // click on the statistics page - which writes these same keys - rebuilt this
    // query and fetched a page of overview rows that page does not render.
    const search = rangeKey(searchParams);

    const selection = useMemo(() => selectionFromParams(new URLSearchParams(search)), [search]);
    const timeframe = selection.timeframe;
    const range = useMemo(
        () => selection.from && selection.to ? {from: selection.from, to: selection.to} : null,
        [selection]);

    // Which target the list is narrowed to, or null for all of them. Resolved
    // by the targets context, which is the one place that decides whether a
    // stored chip still means anything on the instance being looked at.
    const targetFilter = selectedTarget;

    const listQuery = useCallback((extra = {}) => {
        const params = new URLSearchParams({limit: String(PAGE_SIZE), ...extra});

        if (range) {
            params.set("from", formatDateParam(range.from));
            params.set("to", formatDateParam(range.to));
            // The server would otherwise cut days on its own clock, which is
            // UTC in the Docker image and rarely matches the viewer's.
            for (const [key, value] of Object.entries(timezoneParams())) params.set(key, value);
        }

        if (targetFilter != null) params.set("target", String(targetFilter));

        return params.toString();
    }, [range, targetFilter]);

    speedtestsRef.current = speedtests;
    listQueryRef.current = listQuery;

    // Replaced rather than pushed: narrowing a range is refining one view, not
    // arriving at a new one, and stacking every adjustment would make Back walk
    // through each of them.
    const selectTimeframe = useCallback((id) => {
        setSearchParams(rangeToParams(id), {replace: true});
    }, [setSearchParams]);

    const selectRange = useCallback((from, to) => {
        setSearchParams(rangeToParams(timeframeFromRange(from, to), from, to), {replace: true});
    }, [setSearchParams]);

    /**
     * Loads the first page of whatever query is now selected.
     *
     * A newer request supersedes an older one rather than being dropped. This
     * used to open with `if (loadingRef.current) return;` - a ref shared with
     * loadMoreTests - so clicking a range preset while any fetch was in flight
     * discarded the new query outright, with nothing to retry it. The response
     * already on its way then wrote the *old* query's rows into state and left
     * the cursor pointing into that result set, so the list went on mixing two
     * queries: a refresh prepended correctly-in-range rows on top of
     * out-of-range ones, and paging walked the wrong history.
     *
     * The counter is what makes that safe. Only the newest request is allowed
     * to settle; an earlier one returns without touching state, including its
     * loading flag, which the newer request still owns.
     */
    // A restored target list can clear the active filter and trigger another
    // load without an explicit caller. It still belongs to this displayed node.
    const loadInitialTests = useCallback(async ({node = currentNode} = {}) => {
        const generation = ++requestGeneration.current;
        const superseded = () => generation !== requestGeneration.current;

        loadingRef.current = true;
        setLoading(true);
        // Cleared as the query is issued, so the error on screen always belongs
        // to the newest attempt: left standing, the retry below would report
        // the previous failure over the page it had just succeeded in drawing.
        setLoadError(null);
        try {
            const tests = await jsonRequest(`/speedtests?${listQuery()}`, {}, {node});
            if (superseded()) return;

            setLoadError(null);
            setSpeedtests(tests);
            if (tests.length > 0) {
                setCursor(cursorOf(tests));
                setHasMore(tests.length === PAGE_SIZE);
            } else {
                setCursor(null);
                setHasMore(false);
            }
        } catch (error) {
            if (superseded()) return;

            console.error("Failed to load initial tests:", error);
            setLoadError(error);
            /*
             * And the rows still go, which is not the obvious half.
             *
             * Keeping the previous query's list through a failure is the exact
             * fault the statistics page shipped and fixed - its error branch
             * was gated on having no payload, so a later failure drew the
             * previous range's numbers under the new range's heading. Here it
             * would be worse. This provider deliberately does not clear on a
             * range or target change, and TestArea's hooks all run above its
             * early returns: the scroll listener stays live inside the error
             * branch and fires loadMoreTests() on `hasMore &&
             * speedtests.length > 0`, which pages the new query's rows onto the
             * tail of the old query's list from a cursor into a result set
             * nobody is showing - and superseded() cannot catch that, because
             * the retry shares no generation with the load that failed. It also
             * leaks past the page: the status bar reads speedtests[0] as its
             * last-test fallback and has no error branch of its own.
             */
            setSpeedtests([]);
            setCursor(null);
            setHasMore(false);
        } finally {
            if (!superseded()) {
                setLoading(false);
                loadingRef.current = false;
            }
        }
    }, [listQuery, currentNode]);

    // The paging judgements live in paging.js. They used to run inside the
    // setSpeedtests updater - which React runs twice under StrictMode, firing
    // the setCursor it carried twice - and the cursor only advanced when a
    // page brought something new, so a page of already-known rows (the overlap
    // a refresh can leave) was refetched forever.
    //
    // The list itself still changes through an updater: a refresh can prepend
    // rows while this fetch is in flight, and replacing the state with a fold
    // over a snapshot would throw those away. The cursor and hasMore need no
    // snapshot at all - both are read off the fetched page alone.
    const loadMoreTests = useCallback(async () => {
        const now = Date.now();
        if (loadingRef.current || !hasMore || !cursor || (now - lastLoadTimeRef.current) < 500) return;

        // Read, not bumped: a page is more of the query already being shown,
        // not a new one. If the range changes while it is in flight the page
        // belongs to a list that no longer exists and must not be merged in.
        const generation = requestGeneration.current;
        // And the list it was fetched against: a refresh can replace the whole
        // list while this page is in flight, sharing the generation above, so
        // the guard below checks this too before folding the page in.
        const replaceGeneration = replaceGenerationRef.current;

        lastLoadTimeRef.current = now;
        loadingRef.current = true;
        setLoading(true);
        try {
            const fetched = await jsonRequest(
                `/speedtests?${listQuery({after: cursor.created, afterId: cursor.id})}`);
            if (generation !== requestGeneration.current
                || replaceGeneration !== replaceGenerationRef.current) return;

            if (fetched.length > 0) {
                setSpeedtests(prev => applyPage(prev, fetched, PAGE_SIZE).tests);
                setCursor(cursorOf(fetched));
                setHasMore(fetched.length === PAGE_SIZE);
            } else {
                setHasMore(false);
            }
        } catch (error) {
            // Both counters, like the success path above: a replacing refresh
            // leaves requestGeneration alone on purpose, so checking it alone
            // let a stale page's rejection fall through to the setHasMore
            // below - disabling paging on the freshly swapped list, which the
            // retry then rightly refused to undo. A page that belongs to a
            // replaced list has nothing to say about the one that replaced it.
            if (generation !== requestGeneration.current
                || replaceGeneration !== replaceGenerationRef.current) return;

            console.error("Failed to load more tests:", error);
            setHasMore(false);

            /*
             * The retry belongs to the query that failed, and to nothing else.
             *
             * This was a bare setTimeout, never cleared and never re-checking
             * the generation - the discipline every other path in this file is
             * built around. Its `if (cursor)` guard reads as one and is not:
             * the guard at the top of this function returns early unless the
             * cursor is truthy, so the closure
             * always has one and the timer re-enabled paging unconditionally
             * three seconds later. Pick a narrower range in that window and the
             * new list - correctly finished, hasMore already false - was told it
             * had more pages, so TestArea swapped "no more tests" for a spinner
             * and asked for a page of the query that no longer exists.
             */
            // Cleared before it is replaced. Assigning over the ref dropped the
            // previous handle on the floor, so only the newest timer could be
            // cancelled - and an orphan still passes the generation check when
            // a refresh re-enabled paging without bumping it, firing early and
            // shortening the very backoff this is here to provide.
            clearTimeout(retryTimerRef.current);
            // Both counters, not one: a replacing refresh deliberately leaves
            // requestGeneration alone, so a timer armed before the swap still
            // passed this check and told the finished new list it had more
            // pages - the very re-enabling the paragraph above records closing,
            // back through the other counter.
            retryTimerRef.current = setTimeout(() => {
                if (generation === requestGeneration.current
                    && replaceGeneration === replaceGenerationRef.current) setHasMore(true);
            }, RETRY_AFTER_ERROR_MS);
        } finally {
            // A fresh query took the flags over while this page was in flight,
            // and clearing them here would stop its spinner on its behalf.
            if (generation === requestGeneration.current) {
                setLoading(false);
                loadingRef.current = false;
            }
        }
    }, [hasMore, cursor, listQuery]);

    const refreshTests = useCallback(async () => {
        // The same guard the two loads carry. A refresh that was already in
        // flight when the node or the range changed is answering the *previous*
        // question, and ids are per-instance - so its page can overlap the new
        // node's by id and be merged into it, or overlap none of it and replace
        // the list wholesale with another instance's history.
        const generation = requestGeneration.current;

        try {
            const newTests = await jsonRequest(`/speedtests?${listQueryRef.current()}`);
            if (generation !== requestGeneration.current) return;

            /*
             * The rows are here, so whatever the last load could not fetch
             * is over - and this is the only place that can say so. A
             * refresh is not the failed load's generation, so nothing about
             * that failure supersedes it, and clearing only in the two
             * loads left a page holding its rows behind an error branch
             * that returns above them: unreachable but for the retry, with
             * TestArea's scroll listener live behind it paging a history
             * nobody is being shown.
             */
            // A 200 that is not a list is not an answer. Nothing below can use
            // it - applyRefresh hands back what it was given and calls that a
            // merge - and clearing the error over it would take down the one
            // thing on screen that was true.
            if (!Array.isArray(newTests)) return;

            setLoadError(null);

            // Against the list as it is, not as it was when this call was made.
            const {tests, replaced} = applyRefresh(speedtestsRef.current, newTests);

            if (!replaced) {
                // Still through an updater so a page load landing at the same
                // moment is not clobbered. mergeNewTests only ever prepends, so
                // re-running it against the newer snapshot gives the same answer
                // applyRefresh just reached.
                setSpeedtests(prev => mergeNewTests(prev, newTests));
                return;
            }

            // The list was swapped, not grown, so the cursor pointed into a
            // result set that no longer exists - paging from it would walk a
            // history the list is not showing. And a loadMoreTests page already
            // in flight shares this generation, so bump the replace counter it
            // also checks, or it would fold the swapped-away history back in and
            // rewind the cursor into it. The generation itself is left alone -
            // the loads own their loading flags through it, and a refresh sets
            // none of them.
            replaceGenerationRef.current++;
            setSpeedtests(tests);
            setCursor(tests.length > 0 ? cursorOf(tests) : null);
            setHasMore(tests.length === PAGE_SIZE);
        } catch (error) {
            console.error("Failed to refresh tests:", error);
        }
        // No dependency on either: both are read through the refs above, so
        // this callback stays the same object across a list change and the two
        // effects that hold it stop re-subscribing on every page.
    }, []);

    // The list changes through an updater so a concurrent refresh cannot be
    // clobbered; the cursor comes from a fold over the snapshot, which is safe
    // here because a refresh only prepends - the last row, which is all the
    // cursor reads, is the same either way. The old version derived the cursor
    // inside the updater, whose side effects fired twice under StrictMode.
    const deleteTest = useCallback((id) => {
        const removal = removeTest(speedtests, id);

        setSpeedtests(prev => removeTest(prev, id).tests);
        setCursor(removal.cursor);
        if (removal.exhausted) setHasMore(false);
    }, [speedtests]);

    const updateTests = useCallback(() => {
        refreshTests();
    }, [refreshTests]);

    // What is on screen now, for a caller that outlived its render: a storage
    // action can finish after its dialog closed and the reader moved on. A
    // reload naming an instance that is no longer displayed is dropped, since
    // its rows would land in another instance's list.
    const displayed = useRef(null);
    useLayoutEffect(() => {
        displayed.current = {node: Number(currentNode ?? LOCAL_NODE), load: loadInitialTests};
    }, [currentNode, loadInitialTests]);

    const reloadTests = useCallback(async options => {
        const {node, load} = displayed.current;
        if (options?.node !== undefined && options.node !== node) return;
        setHistoryRevision(revision => revision + 1);
        return load(options);
    }, []);

    // The node the rows in hand belong to, so the effect below can tell a node
    // switch apart from a range change riding in through loadInitialTests.
    const lastNodeRef = useRef(currentNode);

    // Keyed on the node, and on the selected range through loadInitialTests:
    // both change what the endpoint answers with, and the list has to be
    // replaced rather than merged - the previous node's tests used to linger
    // under the new node's until the next full reload, and a narrowed range
    // would otherwise leave the tests outside it on screen.
    //
    // On a node switch the rows are dropped before the new ones are asked for,
    // not merely replaced when they arrive. Test and target ids are both
    // per-instance, and TargetsContext refills its byId map for the new node
    // while the old rows are still up - so for the length of the fetch every
    // visible row was labelled and graded against another instance's targets
    // that happen to share its targetId numbers. A range change keeps its rows:
    // they are the right instance's, merely wider than the new window.
    useEffect(() => {
        if (lastNodeRef.current !== currentNode) {
            lastNodeRef.current = currentNode;
            setSpeedtests([]);
            setCursor(null);
            setHasMore(true);
        }

        loadInitialTests();
    }, [currentNode, loadInitialTests]);

    /**
     * And on the permission the rows were served under, which changes what the
     * endpoint puts in them rather than which rows it answers with.
     *
     * A read-only session has stripConnectionIdentity run over every row, and
     * the detail pane draws its Connection fact and its result link from
     * exactly the three fields that strips. Signing in through the header
     * reloads the config and nothing else, so without this the list stayed as
     * the read-only fetch left it and the pane kept its holes until the page
     * was reloaded by hand.
     *
     * loadInitialTests rather than refreshTests: a refresh merges, and
     * mergeNewTests only prepends rows the list does not already know by id, so
     * every stripped row would survive it untouched. Replacing the list means
     * paging starts again from the newest page, which is what a node switch and
     * a range change already do - and what the manual reload this replaces did.
     *
     * The whole config is deliberately not the dependency: it is a fresh object
     * every time it reloads, so the list would be refetched each time the
     * settings dialog saves.
     */
    useEffect(() => {
        fetchedUnderRef.current = reloadOnPermissionChange(
            fetchedUnderRef.current, config.viewMode, loadInitialTests);
    }, [config.viewMode, loadInitialTests]);

    /**
     * The newest test the server knows of, or NO_STATUS_ANSWERED until one has
     * been answered.
     *
     * The placeholder this provider starts on - and the one StatusContext puts
     * back when the node changes - carries neither identity key. Older nodes
     * expose only lastTest, so retain that fallback until they are upgraded.
     */
    const newestTest = status.latestTestId !== undefined
        ? status.latestTestId
        : status.lastTest === undefined
        ? NO_STATUS_ANSWERED
        : status.lastTest?.id ?? null;

    /*
     * The list used to be refetched every five seconds around the clock. A new
     * row can only appear when a run ends, and the polled status already says
     * when that is - so the refresh rides its falling edge instead. Manual runs
     * stay covered twice over: RunUtil refreshes explicitly when the run call
     * returns, and the flag falls either way.
     *
     * And on the newest test's identity beside it, because that edge is a
     * *sample* of a flag that is only true while a round is in flight. The idle
     * poll is five seconds and the live route is only watched once `running`
     * has been seen true, so a round that begins and ends between two polls is
     * never observed at all: no edge, no refresh, and everything hanging off
     * this stays on the previous test until the next run - half an hour on an
     * ordinary schedule. Reachable rather than theoretical: a provider that
     * cannot read its own configuration fails the round in about four seconds,
     * which the history of a live instance has several of, against successful
     * runs of eight to thirty seconds that no five-second poll can miss.
     *
     * latestTestId is a fact rather than a moment - a poll that missed the whole
     * round still carries it. It includes alerts-disabled targets; lastTest
     * remains scoped to the targets whose health the operator is watching.
     *
     * One effect for the two signals, and so one refresh between them: a run
     * that ends the ordinary way reports both in the same answer, and two
     * effects would each ask the server for the same thing.
     *
     * The first answer only records. Reading it as a change would refetch the
     * list, and the statistics page with it, on the first poll of every visit -
     * which is also how a node that never reports a lastTest degrades: the
     * watch never arms and the falling edge carries the refresh alone.
     */
    useEffect(() => {
        const ended = runJustFinished(wasRunningRef.current, status.running);
        const recorded = newestTest !== NO_STATUS_ANSWERED
            && newestTestRef.current !== NO_STATUS_ANSWERED
            && newestTest !== newestTestRef.current;

        if (ended || recorded) {
            setHistoryRevision(revision => revision + 1);
            refreshTests();
        }

        wasRunningRef.current = status.running;
        newestTestRef.current = newestTest;
    }, [status.running, newestTest, refreshTests]);

    // A hidden tab gets no status polls, so a run can end entirely unseen;
    // coming back to the tab is the moment to catch up.
    useEffect(() => {
        const onVisibilityChange = () => {
            if (!document.hidden) {
                setHistoryRevision(revision => revision + 1);
                refreshTests();
            }
        };
        document.addEventListener("visibilitychange", onVisibilityChange);
        return () => document.removeEventListener("visibilitychange", onVisibilityChange);
    }, [refreshTests]);

    // The one timer in here that outlives the call that armed it - the retry a
    // failed page schedules. Everything else is a request that checks its own
    // generation on the way back.
    useEffect(() => () => clearTimeout(retryTimerRef.current), []);

    /**
     * Held across a render that changed none of it.
     *
     * This provider reads StatusContext, because the list refetches on the
     * falling edge of a run - and that context samples the live status every
     * 500ms while a test is running. So this component re-renders twice a second
     * for the length of every speedtest, and it used to hand down a fresh object
     * literal each time. Context has no selectors: a new identity re-renders
     * every consumer, so the whole overview - the list and each of its rows -
     * was reconciled twice a second throughout a run, over a value whose
     * contents had not moved.
     *
     * It works because everything in here is already stable between renders: the
     * four state values, the range and timeframe derived through useMemo above,
     * and six callbacks that are each useCallback'd. A key added here has to be
     * added to the dependencies too, or every consumer gets a stale copy of it -
     * which reads as the list refusing to update rather than as anything to do
     * with this line. speedtestContextValue.test.js holds the two together.
     *
     * reloadTests is for the actions that replace the history wholesale -
     * clearing it, importing one. Those cannot be reconciled by a refresh of the
     * newest page: an import appends *older* rows, which that page never sees,
     * so the merge path reported success and showed nothing.
     */
    const contextValue = useMemo(() => ({
        speedtests, historyRevision, updateTests, reloadTests, deleteTest,
        loadMoreTests, loading, loadError, hasMore, timeframe, range, selectTimeframe, selectRange
    }), [speedtests, historyRevision, updateTests, reloadTests, deleteTest, loadMoreTests, loading, loadError,
        hasMore, timeframe, range, selectTimeframe, selectRange]);

    return (
        <SpeedtestContext.Provider value={contextValue}>
            {props.children}
        </SpeedtestContext.Provider>
    )
}
