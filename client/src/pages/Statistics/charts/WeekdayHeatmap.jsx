import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {useTranslation} from "react-i18next";
import {
    appLocale, convertSpeed, firstWeekday, formatCount, formatHour, formatWithUnit, getSpeedUnit, TIME_FORMAT_12H
} from "@/common/utils/FormatUtil";
import {MIN_HOUR_SAMPLES} from "./peakHours";
import "./weekdayHeatmap.sass";

const HOURS = 24;
const measured = cell => Number.isSafeInteger(cell?.count) && cell.count > 0
    && Number.isFinite(cell.download) && cell.download >= 0;

export const firstSlot = week => Math.max(0, week.findIndex(measured));

// Show whole groups of hours rather than squeezing 24 tap targets onto a
// phone. The modal and the card can have different widths at the same time.
const useColumns = grid => {
    const [columns, setColumns] = useState(6);
    useLayoutEffect(() => {
        if (typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(([{contentRect: {width}}]) => {
            setColumns(width >= 768 ? 24 : width >= 410 ? 12 : 6);
        });
        observer.observe(grid.current);
        return () => observer.disconnect();
    }, [grid]);
    return columns;
};

const WeekdayHeatmap = ({week, slot, onSelect, preferences}) => {
    const {t} = useTranslation();
    const locale = appLocale();
    const grid = useRef(null);
    const moveFocus = useRef(false);
    const columns = useColumns(grid);
    const hour = slot % HOURS;
    const day = Math.floor(slot / HOURS);
    const start = hour - hour % columns;
    const days = [t("calendar.sun"), t("calendar.mon"), t("calendar.tue"), t("calendar.wed"),
        t("calendar.thu"), t("calendar.fri"), t("calendar.sat")];
    const first = firstWeekday() % days.length;
    const hours = Array.from({length: columns}, (_, index) => start + index);
    const {labels, short} = useMemo(() => {
        const clock = preferences?.timeFormat === TIME_FORMAT_12H
            ? new Intl.DateTimeFormat(locale, {hour: "numeric", hour12: true}) : null;
        const labels = Array.from({length: HOURS}, (_, h) => formatHour(h, preferences));
        const short = labels.map((_, h) => clock
            ? clock.formatToParts(new Date(2000, 0, 1, h))
                .filter(part => part.type === "hour" || part.type === "dayPeriod").map(part => part.value).join(" ")
            : String(h).padStart(2, "0"));
        return {labels, short};
    }, [locale, preferences]);
    const selected = measured(week[slot]) ? week[slot] : null;
    const scale = useMemo(() => {
        const values = week.filter(cell => measured(cell) && cell.count >= MIN_HOUR_SAMPLES).map(cell => cell.download);
        return values.length ? {min: Math.min(...values), max: Math.max(...values)} : null;
    }, [week]);
    const unit = getSpeedUnit(preferences);
    const speed = value => formatWithUnit(convertSpeed(value, preferences), unit);
    const dates = useMemo(() => new Intl.DateTimeFormat(locale, {
        year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
        hourCycle: preferences?.timeFormat === TIME_FORMAT_12H ? "h12" : "h23", timeZoneName: "shortOffset"
    }), [locale, preferences?.timeFormat]);
    const samples = Array.isArray(selected?.samples) ? selected.samples.slice(0, 3).filter(sample =>
        Number.isFinite(sample?.at) && Number.isFinite(new Date(sample.at).getTime())
        && Number.isFinite(sample.download) && sample.download >= 0) : [];
    const thin = t("statistics.hourly.thin");
    const empty = t("statistics.hourly.empty");
    const label = t("statistics.hourly.weekdays") + " · " + t("latest.down");
    const average = t("statistics.average");
    const count = t("statistics.hourly.sample_count");
    const summary = cell => !cell ? empty : [
        average + ": " + speed(cell.download),
        count + ": " + formatCount(cell.count),
        ...(cell.count < MIN_HOUR_SAMPLES ? [thin] : [])
    ].join(" · ");

    // Only the active grid moves focus, never its copy behind the modal.
    useLayoutEffect(() => {
        if (moveFocus.current) grid.current.querySelector('[tabindex="0"]')?.focus();
        moveFocus.current = false;
    }, [slot]);

    const navigate = event => {
        const next = {
            ArrowLeft: Math.max(0, hour - 1) + day * HOURS,
            ArrowRight: Math.min(HOURS - 1, hour + 1) + day * HOURS,
            ArrowUp: day === first ? slot : (slot + week.length - HOURS) % week.length,
            ArrowDown: (day + 1) % days.length === first ? slot : (slot + HOURS) % week.length,
            Home: day * HOURS,
            End: day * HOURS + HOURS - 1
        }[event.key];
        if (!Number.isInteger(next)) return;
        event.preventDefault();
        if (next !== slot) {
            moveFocus.current = true;
            onSelect(next);
        }
    };

    return (
        <div className="week-chart">
            <div className="week-scale">
                <strong>{t("latest.down")}</strong>
                {scale && <span>{speed(scale.min)} <i className="week-ramp"/> {speed(scale.max)}</span>}
                <span><i className="week-thin"/> {thin}</span>
                <span><i className="week-empty"/> {empty}</span>
            </div>
            {columns < HOURS && <div className="week-bands">
                {Array.from({length: HOURS / columns}, (_, band) => {
                    const at = band * columns;
                    return <button type="button" key={band} aria-pressed={at === start}
                        onClick={() => onSelect(day * HOURS + at + hour % columns)}>
                        {short[at]}–{short[at + columns - 1]}
                    </button>;
                })}
            </div>}
            <table role="grid" ref={grid} aria-label={label} onKeyDown={navigate}>
                <thead><tr><th/>{hours.map(h => (
                    <th scope="col" key={h} aria-label={labels[h]}>{short[h]}</th>
                ))}</tr></thead>
                <tbody>{days.map((_, index) => {
                    const d = (first + index) % days.length;
                    return <tr key={d}>
                        <th scope="row">{days[d]}</th>
                        {hours.map(h => {
                            const key = d * HOURS + h;
                            const cell = measured(week[key]) ? week[key] : null;
                            const kind = !cell ? "week-empty" : cell.count < MIN_HOUR_SAMPLES ? "week-thin" : "week-filled";
                            const value = kind === "week-filled" && scale.max > scale.min
                                ? (cell.download - scale.min) / (scale.max - scale.min) : 0.5;
                            const name = [days[d], labels[h], summary(cell)].join(" · ");
                            return <td key={h} aria-selected={slot === key}>
                                <button type="button" className={kind} aria-label={name} title={name}
                                    tabIndex={slot === key ? 0 : -1} style={{"--intensity": (25 + value * 75) + "%"}}
                                    onClick={() => onSelect(key)}/>
                            </td>;
                        })}
                    </tr>;
                })}</tbody>
            </table>
            <div className="week-reading" aria-live="polite">
                <strong>{days[day]} {labels[hour]}</strong> · {summary(selected)}
            </div>
            {samples.length > 0 && <details>
                {/* Explicit tabIndex includes this native control in the modal's Tab loop. */}
                <summary tabIndex={0}>{t("statistics.hourly.recent")}</summary>
                {samples.map(({at, download}, index) => <div className="week-test" key={index}>
                    <time dateTime={new Date(at).toISOString()}>{dates.format(at)}</time>
                    <strong>{speed(download)}</strong>
                </div>)}
            </details>}
        </div>
    );
};

export default WeekdayHeatmap;
