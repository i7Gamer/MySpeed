import React, {useEffect, useState} from "react";
import {t} from "i18next";
import {request} from "@/common/utils/RequestUtil";
import {appLocale, formatBytes, formatCount} from "@/common/utils/FormatUtil";
import {TIME_FORMAT_12H} from "@/common/contexts/Preferences/constants";

const DEBOUNCE_MS = 300;
const MAX_AGE = 5 * 60_000;
const THIRTY_DAYS = 30 * 86400_000;
const stateKeys = {
    quiet: "update.preview.quiet",
    disabled: "update.preview.disabled",
    paused: "update.preview.paused",
    invalid: "update.preview.invalid",
    unavailable: "update.preview.unavailable",
    legacy: "update.preview.legacy",
    loading: "update.preview.loading",
    expired: "update.preview.expired"
};
const hasStarts = state => state === "ready" || state === "partial";
const count = value => Number.isSafeInteger(value) && value >= 0;

// The server supplies the true offset of every tick. Use the browser only to
// localize the shifted wall clock. Browser and scheduler tzdata may disagree.
const validPreview = (data, cron) => {
    if (data?.state === "invalid") return true;
    if (data?.checkedCron !== cron) return false;
    if (data.state === "disabled") return data.bytes === 0 && data.rounds === 0;
    if (!hasStarts(data.state)) return ["paused", "quiet"].includes(data.state);
    return typeof data.zone === "string" && data.zone.length > 0 && data.zone.length <= 100
        && count(data.rounds) && count(data.targets) && data.targets > 0
        && (data.bytes === null || count(data.bytes)) && count(data.asOf)
        && Array.isArray(data.runs)
        && (data.state === "partial" ? data.runs.length > 0 && data.runs.length < 5 : data.runs.length === 5)
        && data.runs.every((run, i) => count(run?.at) && run.at < 8e15
            && run.at > (i ? data.runs[i - 1].at : data.asOf)
            && Number.isInteger(run.offset) && Math.abs(run.offset) <= 14 * 60)
        && (data.state !== "partial" || data.rounds === data.runs.filter(run => run.at <= data.asOf + THIRTY_DAYS).length);
};

// The parent keys this component on the complete draft and the selected node.
// An earlier answer can therefore never be shown for a different selection,
// even if transport cancellation is ignored or the user edits A → B → A.
export const SchedulePreview = ({cron, node, offset, preferences, legacy, draftKey, onReview}) => {
    const [preview, setPreview] = useState(null);
    const [revision, setRevision] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        let expiry;
        const expire = () => {
            onReview(null);
            setPreview({state: "expired"});
        };
        const debounce = setTimeout(async () => {
            const started = performance.now();
            try {
                const response = await request("/config/schedulePreview", "POST", {cron}, {}, {
                    node, signal: controller.signal, cache: "no-store"
                });
                const data = response.ok ? await response.json() : null;
                if (controller.signal.aborted) return;
                if (response.status === 404) return setPreview({state: "legacy"});
                if (!validPreview(data, cron)) return setPreview({state: "unavailable"});
                if (hasStarts(data.state)) {
                    // No background re-fetch. Expire a displayed forecast at
                    // its first tick (or after five minutes), not every poll.
                    const lifetime = data.runs[0].at - data.asOf - (performance.now() - started);
                    if (lifetime <= 0) return expire();
                    expiry = setTimeout(expire, Math.min(MAX_AGE, lifetime));
                }
                onReview({key: draftKey, valid: data.state !== "invalid"});
                setPreview(data);
            } catch {
                if (controller.signal.aborted) return;
                setPreview({state: "unavailable"});
            }
        }, DEBOUNCE_MS);

        return () => {
            controller.abort();
            clearTimeout(debounce);
            clearTimeout(expiry);
        };
    }, [cron, node, revision, draftKey, onReview]);

    const state = preview?.state ?? "loading";
    if (!hasStarts(state)) return (
        <div className="schedule-preview" role="status">
            <p>{t(stateKeys[state])}</p>
            {state === "legacy" && legacy}
            {["expired", "unavailable", "paused", "legacy"].includes(state) && (
                <button type="button" className="dialog-btn" onClick={() => {
                    onReview(null);
                    setPreview(null);
                    setRevision(n => n + 1);
                }}>{t("update.preview.refresh")}</button>
            )}
        </div>
    );

    const day = new Intl.DateTimeFormat(appLocale(), {
        timeZone: "UTC", year: "numeric", month: "short", day: "numeric"
    });
    const time = new Intl.DateTimeFormat(appLocale(), {
        timeZone: "UTC", hour: "2-digit", minute: "2-digit", hour12: preferences?.timeFormat === TIME_FORMAT_12H
    });
    const {zone, runs, rounds, targets, bytes} = preview;
    const explanation = bytes !== null ? "update.preview.basis"
        : preview.modeUnknown ? "update.preview.mode" : "update.preview.unknown";
    const transition = runs.some(run => run.offset !== runs[0].offset);
    return (
        <div className="schedule-preview" role="status">
            <h3>{t("update.preview.next")} <span>{zone}</span></h3>
            <ol>
                {runs.map(({at, offset}) => {
                    const wall = at - offset * 60_000;
                    return (
                        <li key={at}>
                            <span>{day.format(wall)}</span>
                            <time dateTime={new Date(at).toISOString()}>
                                {time.format(wall)}
                                {transition && ` UTC${offset <= 0 ? "+" : "−"}${Math.floor(Math.abs(offset) / 60)}:${String(Math.abs(offset) % 60).padStart(2, "0")}`}
                            </time>
                        </li>
                    );
                })}
            </ol>
            {state === "partial" && <p>{t("update.preview.partial")}</p>}
            {offset && <p>{t("update.preview.offset")}</p>}
            <h3>{t("update.preview.usage")}
                {bytes !== null && <strong>≈ {formatBytes(Number(bytes.toPrecision(2)))}</strong>}
            </h3>
            <p>{t("update.preview.rounds")}: ≈ {formatCount(rounds)} · {t("update.preview.targets")}: {formatCount(targets)}</p>
            <p>{t(explanation)}</p>
        </div>
    );
};
