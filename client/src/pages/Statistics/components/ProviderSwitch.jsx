import {useContext, useEffect, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {t} from "i18next";
import {FontAwesomeIcon} from "@fortawesome/react-fontawesome";
import {faRightLeft} from "@fortawesome/free-solid-svg-icons";
import ChartModal from "@/common/components/ChartModal";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {TargetsContext} from "@/common/contexts/Targets";
import {appLocale, convertSpeed, formatDay, getSpeedUnit} from "@/common/utils/FormatUtil";
import {statisticsRequest} from "@/common/utils/StatisticsRequest";
import {formatDateParam, timezoneParams} from "@/common/utils/TimeframeUtil";
import "./providerSwitch.sass";

const DAY = 86400000;
const count = n => Number.isSafeInteger(n) && n >= 0;
const isoDay = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
const period = side => count(side?.total) && count(side.failed) && side.failed <= side.total
    && isoDay(side.from) && isoDay(side.to) && side.from <= side.to;
const supported = (sample, side, slots) => count(sample?.matched) && count(sample.usable)
    && slots <= sample.matched && sample.matched <= sample.usable && sample.usable <= side.total - side.failed
    && (slots !== 0 || sample.matched === 0);

// An older node may reject the query or ignore the parameter entirely.
// Never pass a normal stats payload or a different target/date off as a match.
const matches = (report, date, zone, target) => {
    if (report?.target !== target || report.date !== date || report.zone !== zone) return false;
    const {after, before} = report;
    // Compare day labels in UTC, not elapsed time across a clock change.
    const anchor = Date.parse(date);
    if (!period(before) || Date.parse(before.from) !== anchor - 28 * DAY || Date.parse(before.to) !== anchor - DAY)
        return false;
    if (after?.from === null) {
        if (after.to !== null || after.total !== 0 || after.failed !== 0) return false;
    } else if (!period(after) || Date.parse(after.from) !== anchor + DAY || Date.parse(after.to) > anchor + 28 * DAY)
        return false;
    return ["download", "upload", "ping"].every(key => {
        const metric = report.metrics?.[key];
        if (!count(metric?.slots) || metric.slots > 168
            || !supported(metric.before, before, metric.slots) || !supported(metric.after, after, metric.slots))
            return false;
        const v = metric.values;
        if (metric.slots < 3) return v === null;
        return v && [v.before, v.after, v.low, v.high].every(Number.isFinite)
            && v.before >= 0 && v.after >= 0 && v.low <= v.high;
    });
};

const day = value => formatDay(new Date(value + "T12:00:00"));

const Period = ({label, data}) => (
    <div>
        <h3>{label}</h3>
        <span>{data.from ? day(data.from) + " – " + day(data.to) : t("statistics.switch.pending")}</span>
        <small>{t("statistics.overview.total_title")}: {data.total} · {t("statistics.overview.failed_title")}: {data.failed}</small>
    </div>
);

const Metric = ({title, data, latency = false}) => {
    const [preferences] = useContext(PreferencesContext);
    const {before, after, slots, values} = data;
    const unit = latency ? t("latest.ping_unit") : getSpeedUnit(preferences);
    const number = (raw, signed = false) => {
        const n = latency ? raw : Math.sign(raw) * convertSpeed(Math.abs(raw), preferences);
        if (!Number.isFinite(n)) return "—";
        return n.toLocaleString(appLocale(), {maximumFractionDigits: 2, signDisplay: signed ? "exceptZero" : "auto"});
    };

    return (
        <div className="provider-switch-metric">
            <div>
                <h3>{title} <small>({unit})</small></h3>
                <small>{t("statistics.switch.slots")}: {slots}</small>
                <small>{t("statistics.switch.coverage")}: {before.matched}/{before.usable} → {after.matched}/{after.usable}</small>
            </div>
            {values ? (
                <div>
                    <strong>{number(values.before)} → {number(values.after)} ({number(values.after - values.before, true)})</strong>
                    <small>{t("statistics.switch.spread")}: {number(values.low, true)} … {number(values.high, true)}</small>
                </div>
            ) : <p>{t("statistics.switch.sparse")}</p>}
        </div>
    );
};

const Results = ({report}) => (
    <>
        <div className="provider-switch-periods">
            <Period label={t("statistics.switch.before")} data={report.before}/>
            <Period label={t("statistics.switch.after")} data={report.after}/>
        </div>
        <Metric title={t("latest.down")} data={report.metrics.download}/>
        <Metric title={t("latest.up")} data={report.metrics.upload}/>
        <Metric title={t("latest.ping")} data={report.metrics.ping} latency/>
        <p>{t("statistics.switch.method")}</p>
    </>
);

const Compare = ({node, target, zone, canSnapshotTargets}) => {
    const [date, setDate] = useState("");
    const [result, setResult] = useState(null);
    const request = useRef(null);
    useEffect(() => () => request.current?.abort(), []);

    const submit = async event => {
        event.preventDefault();
        if (!date || !target || !zone || result?.loading || !canSnapshotTargets?.(node)) return;
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        setResult({loading: true});
        const query = new URLSearchParams({switchDate: date, target: String(target), tz: zone});
        try {
            const payload = await statisticsRequest("/speedtests/statistics/?" + query, {node, signal: controller.signal});
            if (controller.signal.aborted) return;
            const report = payload?.providerSwitch;
            setResult(matches(report, date, zone, target) ? {report} : {error: "statistics.switch.unavailable"});
        } catch (error) {
            if (controller.signal.aborted) return;
            if (error?.capacity === "busy") setResult({error: "statistics.request_errors.busy"});
            else if (error?.capacity === "range") setResult({error: "statistics.switch.large"});
            else setResult({error: "statistics.switch.unavailable"});
        }
    };

    return (
        <section className="provider-switch">
            <h2>{t("statistics.switch.title")}</h2>
            {!target ? <p>{t("statistics.switch.choose")}</p> : !zone ? <p>{t("statistics.switch.unavailable")}</p> : (
                <>
                    <p>{t("test.details.target")} #{target} · {zone}</p>
                    <form onSubmit={submit}>
                        <label>
                            {t("statistics.switch.date")}
                            <input type="date" required min="1000-01-01" max={formatDateParam(new Date())} value={date}
                                   onChange={event => {
                                       request.current?.abort();
                                       setDate(event.target.value);
                                       setResult(null);
                                   }}/>
                        </label>
                        <button type="submit" disabled={!date || result?.loading}>
                            {result?.loading ? t("statistics.switch.loading") : t("statistics.switch.run")}
                        </button>
                    </form>
                    <p>{t("statistics.switch.window")}</p>
                    <div aria-live="polite" aria-busy={Boolean(result?.loading)}>
                        {result?.error && <p role="alert">{t(result.error)}</p>}
                        {result?.report && <Results report={result.report}/>}
                    </div>
                </>
            )}
        </section>
    );
};

// This control belongs beside the normal comparison, not in its offset list:
// the other charts and their selected range do not change. No load on mount.
export const ProviderSwitch = ({node}) => {
    const [open, setOpen] = useState(false);
    const {confirmedTarget, targets, targetsReadyFor, canSnapshotTargets} = useContext(TargetsContext);
    const id = targetsReadyFor?.(node)
        ? (targets.length === 1 ? targets[0].id : confirmedTarget) : null;
    const target = Number.isSafeInteger(id) && id > 0 && targets.some(item => item.id === id) ? id : null;
    const zone = timezoneParams().tz;
    return (
        <>
            <button type="button" className="provider-switch-trigger" aria-haspopup="dialog" onClick={() => setOpen(true)}>
                <FontAwesomeIcon icon={faRightLeft}/>{t("statistics.switch.title")}
            </button>
            {open && createPortal(
                <ChartModal isOpen label={t("statistics.switch.title")} onClose={() => setOpen(false)}>
                    <Compare key={JSON.stringify([node, target, zone])} node={node} target={target} zone={zone}
                             canSnapshotTargets={canSnapshotTargets}/>
                </ChartModal>, document.body)}
        </>
    );
};
