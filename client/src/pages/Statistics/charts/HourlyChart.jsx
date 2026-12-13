import ChartWrapper from "@/common/components/ChartWrapper";
import {useTranslation} from "react-i18next";
import { useMemo, useContext, useEffect, useRef, memo } from "react";
import { t } from "i18next";
import { PreferencesContext } from "@/common/contexts/Preferences";
import { appLocale, convertSpeed, formatHour, getSpeedUnit } from "@/common/utils/FormatUtil";
import { chartMotion, tooltipTheme, withAlpha } from "@/pages/Statistics/charts/lineChartConfig";
import { useChartTheme } from "@/pages/Statistics/charts/useChartTheme";
import { clickable } from "@/common/utils/Clickable";
import "./SpeedChart/styles.sass";
import WeekdayHeatmap, {firstSlot} from "./WeekdayHeatmap";

// The bars are wide enough that a solid fill would flatten the grid behind
// them; the border carries the edge at full strength.
const BAR_FILL_ALPHA = 0.75;

const HourlyChart = memo((props) => {
    useTranslation();
    const [preferences] = useContext(PreferencesContext);
    const speedUnit = getSpeedUnit(preferences);
    const themeColors = useChartTheme();

    const chartData = useMemo(() => {
        if (!props.hourlyAverages) return { labels: [], datasets: [] };

        // Inline rather than through a one-line wrapper: the wrapper closed over
        // `preferences`, which this memo already depends on, so it was a second
        // name for the dependency the memo is keyed on.
        const labels = props.hourlyAverages.map(h => formatHour(h.hour, preferences));

        return {
            labels,
            datasets: [
                {
                    label: t("latest.down"),
                    data: props.hourlyAverages.map(h => convertSpeed(h.download, preferences)),
                    backgroundColor: withAlpha(themeColors.download, BAR_FILL_ALPHA),
                    borderColor: themeColors.download,
                    borderWidth: 1.5,
                    borderRadius: 6
                },
                {
                    label: t("latest.up"),
                    data: props.hourlyAverages.map(h => convertSpeed(h.upload, preferences)),
                    backgroundColor: withAlpha(themeColors.upload, BAR_FILL_ALPHA),
                    borderColor: themeColors.upload,
                    borderWidth: 1.5,
                    borderRadius: 6
                }
            ]
        };
    }, [props.hourlyAverages, preferences, themeColors]);

    const chartOptions = useMemo(() => ({
        responsive: true,
        maintainAspectRatio: false,
        resizeDelay: 100,
        // The app's locale for the tick formatting, as lineChartOptions says.
        locale: appLocale(),
        ...chartMotion,
        plugins: {
            tooltip: {
                ...tooltipTheme(themeColors),
                callbacks: {
                    label: (item) => `${item.dataset.label}: ${item.formattedValue} ${speedUnit}`,
                    afterBody: (items) => {
                        const hourIndex = items[0].dataIndex;
                        const count = props.hourlyAverages[hourIndex]?.count || 0;
                        return `\n${t("statistics.hourly.sample_count")}: ${count}`;
                    }
                }
            },
            legend: {
                position: "bottom",
                labels: {
                    usePointStyle: true,
                    pointStyle: 'rect',
                    padding: 20,
                    color: themeColors.tickColor,
                    font: {
                        size: 12,
                        weight: 500
                    }
                }
            },
            // The crosshair plugin is registered globally, so it draws on this
            // chart too - and it reads its colour off the options. Without this
            // it fell back to the literal it keeps for a chart that says
            // nothing, which is a colour no palette owns.
            crosshair: {
                color: themeColors.crosshair
            }
        },
        scales: {
            x: {
                grid: {
                    color: themeColors.gridColor,
                    drawBorder: false
                },
                border: {
                    display: false
                },
                ticks: {
                    color: themeColors.tickColor,
                    maxRotation: 0
                }
            },
            y: {
                beginAtZero: true,
                grid: {
                    color: themeColors.gridColor,
                    drawBorder: false
                },
                border: {
                    display: false
                },
                ticks: {
                    color: themeColors.tickColor
                }
            }
        }
    }), [themeColors, props.hourlyAverages, speedUnit]);

    const {weekdayHours, weekdayCell, onWeekdayCell, onClick, expanded} = props;
    const supported = Array.isArray(weekdayHours) && weekdayHours.length === 7 * 24 && !!onWeekdayCell;
    const byDay = supported && Number.isInteger(weekdayCell);
    const title = t("statistics.hourly.title");

    // Changing modes in the dialog replaces the opener on the card. If
    // the modal's usual focus restore lost its target, use that replacement.
    const opener = useRef(null);
    const wasExpanded = useRef(false);
    useEffect(() => {
        if (wasExpanded.current && !expanded && document.activeElement === document.body)
            opener.current?.focus();
        wasExpanded.current = expanded;
    }, [expanded]);

    return (
        // Named, like the latency chart beside it, so the two-column stage can
        // give the two of them a row each - see pages/Statistics/styles.sass.
        <div className="chart-container hourly-chart" data-weekday={byDay || undefined}>
            <div className="chart-header">
                <h3 className="chart-title">{title}</h3>
                {supported && <button type="button" className="week-toggle" aria-pressed={byDay}
                    onClick={() => onWeekdayCell(byDay ? null : firstSlot(weekdayHours))}>
                    {t("statistics.hourly.weekdays")}
                </button>}
                {byDay && onClick && <button type="button" className="week-expand" ref={opener} onClick={onClick}
                    aria-label={t("test.details.show")}>↗</button>}
            </div>
            {byDay ? (
                <WeekdayHeatmap week={weekdayHours} slot={weekdayCell} onSelect={onWeekdayCell} preferences={preferences}/>
            ) : (
                <div className="chart-body" ref={opener} {...clickable(onClick)} aria-label={onClick ? title : undefined}>
                    <ChartWrapper type="bar" data={chartData} options={chartOptions} accessibleName={title} />
                </div>
            )}
        </div>
    );
});

export default HourlyChart;
