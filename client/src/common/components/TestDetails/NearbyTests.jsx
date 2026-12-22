import {useContext, useEffect, useId, useRef, useState} from "react";
import {t} from "i18next";
import {ConfigContext} from "@/common/contexts/Config";
import {NodeContext} from "@/common/contexts/Node";
import {TargetsContext} from "@/common/contexts/Targets";
import {SpeedtestContext} from "@/common/contexts/Speedtests";
import {appLocale} from "@/common/utils/FormatUtil";
import {jsonRequest} from "@/common/utils/RequestUtil";
import {targetColour} from "@/common/utils/TargetUtil";

const MINUTES = 5;
const WINDOW_MS = MINUTES * 60 * 1000;
const positiveId = id => Number.isSafeInteger(id) && id > 0;
const formatSeconds = offsetMs => new Intl.NumberFormat(appLocale(), {
    signDisplay: "exceptZero", maximumFractionDigits: 3, useGrouping: false
}).format(offsetMs / 1000);

// Never treat an older node's unrelated payload, a changed set of targets
// or a truncated comparison as evidence that there was no nearby test.
const parseResults = (reply, test, ids) => {
    if (reply?.id !== test.id || reply.created !== test.created || reply.targetId !== test.targetId
        || reply.windowMs !== WINDOW_MS || !Array.isArray(reply.others)
        || reply.others.length !== ids.length - 1) return null;

    const missing = new Set(ids.filter(id => id !== test.targetId));
    const results = new Map();
    for (const entry of reply.others) {
        if (!missing.delete(entry?.targetId)) return null;
        const result = entry.result;
        if (result !== null && !(Number.isSafeInteger(result?.offsetMs)
            && Math.abs(result.offsetMs) <= WINDOW_MS && typeof result.failed === "boolean")) return null;
        results.set(entry.targetId, result);
    }
    return missing.size ? null : results;
};

const Comparison = ({test, ids, node}) => {
    const region = useId();
    const pending = useRef(null);
    const [state, setState] = useState(null);
    useEffect(() => () => pending.current?.abort(), []);

    const toggle = async () => {
        if (state) {
            pending.current?.abort();
            setState(null);
            return;
        }

        const controller = new AbortController();
        pending.current = controller;
        const {signal} = controller;
        setState({loading: true});
        try {
            const reply = await jsonRequest("/speedtests/" + test.id + "/nearby", {}, {
                signal, node, cache: "no-store"
            });
            if (!signal.aborted) setState({results: parseResults(reply, test, ids)});
        } catch {
            if (!signal.aborted) setState({results: null});
        }
    };

    return (
        <div className="detail-nearby">
            <button type="button" aria-expanded={Boolean(state)} aria-controls={region} onClick={toggle}>
                {t("test.nearby.compare")}
            </button>
            <div id={region} role="status" aria-busy={Boolean(state?.loading)}>
                {state?.loading && <p>{t("test.loading_more")}</p>}
                {state?.results === null && <p>{t("test.nearby.unavailable")}</p>}
                {state?.results && (
                    <>
                        <p>{t("test.nearby.method", {target: test.targetId, minutes: MINUTES})}</p>
                        <ul>
                            {ids.map((id, index) => {
                                if (id === test.targetId) return null;
                                const result = state.results.get(id);
                                return (
                                    <li key={id}>
                                        <span className="detail-target-name">
                                            <span className="target-dot" style={{background: targetColour(index)}}/>
                                            {t("test.details.target")} #{id}
                                        </span>
                                        {result ? (
                                            <>
                                                <strong>{result.failed ? t("failed") : t("test.nearby.completed")}</strong>
                                                <span>{t("test.details.seconds", {
                                                    seconds: formatSeconds(result.offsetMs)
                                                })}</span>
                                            </>
                                        ) : <span>{t("test.nearby.missing")}</span>}
                                    </li>
                                );
                            })}
                        </ul>
                    </>
                )}
            </div>
        </div>
    );
};

export const NearbyTests = ({test}) => {
    const node = useContext(NodeContext)[2];
    const [config] = useContext(ConfigContext);
    const {targets = [], selectedTarget} = useContext(TargetsContext);
    const {historyRevision, speedtests} = useContext(SpeedtestContext);
    const ids = targets.map(target => target.id);

    if ((!positiveId(node) && node !== 0) || !positiveId(test.id) || !positiveId(test.targetId)
        || !ids.includes(test.targetId) || !ids.every(positiveId) || new Set(ids).size !== ids.length
        || typeof test.created !== "string" || test.created.length !== 24
        || !Number.isFinite(Date.parse(test.created)) || new Date(test.created).toISOString() !== test.created)
        return <p>{t("test.nearby.unavailable")}</p>;
    if (ids.length === 1) return <p>{t("test.nearby.only")}</p>;

    // A node can have exactly the same test and target IDs as another.
    // A deletion also changes the list without bumping historyRevision.
    // Remount before paint, abort on exit, and never send a background read.
    const key = JSON.stringify([node, test.id, test.created, test.targetId, ids, selectedTarget,
        historyRevision, speedtests?.length, config?.viewMode, config?.previewMode]);
    return <Comparison key={key} node={node} test={test} ids={ids}/>;
};
