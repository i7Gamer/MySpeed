import {createRoot} from "react-dom/client";
import {t} from "i18next";
import {PRODUCT_NAME} from "@/common/utils/InvariantText";
import {
    appLocale, formatCount, formatDay, formatLatencyWithUnit, formatPercent,
    formatWithUnit, getSpeedUnit, spanInWords
} from "@/common/utils/FormatUtil";
import {failureRate, LATENCY_FAIR, shareOf, SPEED_GOOD} from "@/common/utils/TestUtil";
import {reportFor} from "./providerReportData";
import reportStyles from "./providerReport.sass?inline";

const Stat = ({label, children}) => <div><dt>{label}</dt><dd>{children}</dd></div>;

const ratio = (part, total) =>
    formatCount(part) + " / " + formatCount(total) + " · " + formatPercent(shareOf(part, total));

/** An ISP-facing snapshot always uses the line-rate unit, not a download manager's MB/s. */
export const ProviderReport = ({report, print}) => {
    const {from, to, allTime, target, total, failed, dated, gap, download, upload, ping, met, measured} = report;
    const {downloadTarget, uploadTarget, pingTarget} = report;
    const enough = total - failed >= 2 && (download !== null || upload !== null);
    const references = [
        downloadTarget && t("latest.down") + " " + formatWithUnit(downloadTarget, getSpeedUnit()),
        uploadTarget && t("latest.up") + " " + formatWithUnit(uploadTarget, getSpeedUnit()),
        pingTarget && t("latest.ping") + " " + formatWithUnit(pingTarget, t("latest.ping_unit"))
    ].filter(Boolean);
    return (
        <>
            <aside>
                <span>{t("statistics.report.local")}</span>
                <button type="button" onClick={print}>{t("statistics.report.print")}</button>
            </aside>
            <main>
                <header>
                    <strong>{PRODUCT_NAME}</strong>
                    <span>{t("test.details.target")} #{target}</span>
                </header>
                <h1>{t("statistics.report.title")}</h1>
                <p>{allTime && t("calendar.all_time") + " · "}{formatDay(from)} – {formatDay(to)}</p>
                <h2>{t("statistics.values.median")}</h2>
                {enough ? (
                    <dl className="medians">
                        <Stat label={t("latest.down")}>{formatWithUnit(download, getSpeedUnit())}</Stat>
                        <Stat label={t("latest.up")}>{formatWithUnit(upload, getSpeedUnit())}</Stat>
                        <Stat label={t("latest.ping")}>{formatLatencyWithUnit(ping, t("latest.ping_unit"))}</Stat>
                    </dl>
                ) : <p>{t("statistics.report.insufficient")}</p>}
                {enough && <p className="note">{t("statistics.report.coverage")}</p>}
                <h2>{t("statistics.values.samples")}</h2>
                <dl>
                    <Stat label={t("statistics.overview.total_title")}>{formatCount(total)}</Stat>
                    <Stat label={t("statistics.overview.failed_title")}>
                        {formatCount(failed)} · {formatPercent(failureRate(total, failed))}
                    </Stat>
                    <Stat label={t("statistics.report.dated")}>{formatCount(dated)} / {formatCount(total)}</Stat>
                    {gap !== null && <Stat label={t("statistics.overview.gap_title")}>{spanInWords(gap)}</Stat>}
                </dl>
                <h2>{t("statistics.report.rating")}</h2>
                {measured === null && <p>{t("statistics.report.unknown")}</p>}
                {measured === 0 && <p>{t("statistics.report.unrated")}</p>}
                {measured > 0 && (
                    <>
                        <dl>
                            <Stat label={t("statistics.overview.target_met_title")}>{ratio(met, measured)}</Stat>
                            <Stat label={t("statistics.report.missed")}>{ratio(measured - met, measured)}</Stat>
                        </dl>
                        {references.length > 0 && (
                            <p className="reference"><strong>{t("statistics.report.reference")}</strong>
                                {" · "}{references.join(" · ")}</p>
                        )}
                        <p className="note">{t("statistics.report.grading", {speed: SPEED_GOOD, ping: LATENCY_FAIR})}</p>
                    </>
                )}
            </main>
        </>
    );
};

/**
 * Give the browser a clean print document, not the dashboard hidden under
 * @media print. Even browser-generated headers should see only about:blank
 * and a generic title. No export call, links, scripts, fonts or remote images.
 * The preview opens on one gesture; only its own Print button calls print().
 */
export const openProviderReport = (stats, selection) => {
    const report = reportFor(stats, selection);
    if (report.error === "empty") return selection.dateRange
        ? t("test.not_available_in_range", {from: formatDay(selection.dateRange.from), to: formatDay(selection.dateRange.to)})
        : t("test.not_available");
    if (report.error === "target") return t("statistics.report.single");
    if (report.error === "history") return t("statistics.report.history");
    if (report.error) return t("statistics.report.mismatch");

    const preview = window.open("about:blank", "_blank");
    if (!preview) return t("statistics.report.blocked");
    preview.opener = null;
    const doc = preview.document;
    doc.documentElement.lang = appLocale();
    doc.title = PRODUCT_NAME + " · " + t("statistics.report.title");
    // A blank tab can retain browser navigation metadata. Keep even
    // accidental future links and asset loads out of the report.
    const policy = doc.createElement("meta");
    policy.httpEquiv = "Content-Security-Policy";
    policy.content = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
    const referrer = doc.createElement("meta");
    referrer.name = "referrer";
    referrer.content = "no-referrer";
    const viewport = doc.createElement("meta");
    viewport.name = "viewport";
    viewport.content = "width=device-width, initial-scale=1";
    const style = doc.createElement("style");
    style.textContent = reportStyles;
    doc.head.append(policy, referrer, viewport, style);
    createRoot(doc.body).render(<ProviderReport report={report} print={() => preview.print()}/>);
    return null;
};
