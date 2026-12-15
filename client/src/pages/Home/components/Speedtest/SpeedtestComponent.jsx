import React, {forwardRef, useContext, useRef, useState, useImperativeHandle} from "react";
import {FontAwesomeIcon} from "@fortawesome/react-fontawesome";
import {
    faArrowDown, faArrowUp, faChevronDown, faClockRotateLeft, faClose,
    faExclamationTriangle, faInfo, faLinkSlash, faPingPongPaddleBall,
    faTrashCan, faWaveSquare
} from "@fortawesome/free-solid-svg-icons";
import {SpeedtestContext} from "@/common/contexts/Speedtests";
import {assertOk, deleteRequest} from "@/common/utils/RequestUtil";
import "./styles.sass";
import {describeError} from "@/common/components/TestDetails/utils/errors";
import TestDetails from "@/common/components/TestDetails";
import {t} from "i18next";
import {Trans} from "react-i18next";
import {useAlert} from "@/common/contexts/Alert";
import {ConfigContext} from "@/common/contexts/Config";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {
    formatDateTime, formatLatency, formatShortTime, formatWhole, getSpeedUnit, NOT_MEASURED, printableFigure,
    wholeSpeed
} from "@/common/utils/FormatUtil";
import FigureWithUnit from "@/common/components/FigureWithUnit";
import {
    bufferbloatInfo, downloadInfo, jitterInfo, packetLossInfo, pingInfo, uploadInfo
} from "@/common/utils/MetricInfo";
import {bufferbloatColour, isFailedTest, isMeasured, jitterColour, packetLossColour, readableFigure} from "@/common/utils/TestUtil";
import {clickable} from "@/common/utils/Clickable";
import HelpButton from "@/common/components/HelpButton";
import {useMetricInfo} from "@/common/hooks/useMetricInfo";

const SpeedtestComponent = forwardRef((props, forwardedRef) => {
    const updateToast = useContext(ToastNotificationContext);
    const alert = useAlert();
    const [config] = useContext(ConfigContext);
    const {deleteTest} = useContext(SpeedtestContext);
    const [preferences] = useContext(PreferencesContext);
    const [expanded, setExpanded] = useState(false);

    const ref = useRef();
    // Shared with the detail pane this row opens, which draws the same icons
    // for the same measurements - the click is stopped in there, because the
    // whole row is the control that expands the panel.
    const openInfo = useMetricInfo();

    useImperativeHandle(forwardedRef, () => ref.current);

    // The friendly reason, or null when the output is not one we can explain.
    // The row shows only this sentence; the panel below appends the raw output,
    // which is a wall of JSON.
    const failed = isFailedTest(props.test);
    const reason = describeError(props.error);

    // The whole label. It used to be prefixed with a translated preposition,
    // which the cell has no room for outside English - see the date-cell tests
    // for why the word is gone rather than shortened.
    //
    // It also used to choose between this and a named day, for rows standing
    // for a whole day. The controller stopped producing those when listAverage
    // was removed in June 2025, so that branch spent a year unreachable - the
    // importer does not accept the value either, taking only "auto" and
    // "custom". Gone with it, rather than left to read as a live choice.
    let timeString = formatShortTime(props.time, preferences);

    /**
     * The three figures the row prints, all of them whole.
     *
     * This list is read down its columns and not across its rows - that is what
     * the fixed grid in the stylesheet is for - and a column reads as one when
     * its figures are the same width. The latency column stopped being that when
     * the ping started keeping decimals; see formatWhole.
     *
     * Rounded after the conversion, not before it: MB/s is an eighth of what the
     * column stores, so rounding first would print a different measurement. And
     * rounded ONCE, through wholeSpeed - re-rounding the two-decimal conversion
     * printed every [8n+3.96, 8n+4) band one megabyte high, on this row alone
     * once the four statistics cards moved: one test, two whole numbers, and
     * the pane this very row opens siding with the cards.
     *
     * The ping is rounder here than the figure its icon is graded from, which is
     * deliberate - see the pingLevel comment in TestArea for why the colour has
     * to stay where it is.
     *
     * Rendered through FigureWithUnit, so what no reader can read - the -1 a
     * mixed row's unmeasured columns carry, junk, an absent column - says N/A
     * instead of printing as a reading beside its unit. A fully failed row
     * never draws these at all; the error branch below is that gate.
     */
    const pingValue = formatWhole(props.ping);
    const downValue = wholeSpeed(props.down, preferences);
    const upValue = wholeSpeed(props.up, preferences);
    const speedUnit = getSpeedUnit(preferences);

    // The trimmed jitter the chip below both grades and prints - and refuses
    // through printableFigure, the unitless half of formatWithUnit's
    // judgement: this chip prints no unit, so it cannot borrow
    // formatLatencyWithUnit's refusal the way the pane's chip does, and a
    // "-1" here beside that pane's "N/A" was the row and its pane answering
    // one question two ways.
    const jitterText = formatLatency(props.jitter);

    /**
     * What the line does before anything is asked of it, beside the latency
     * itself. The same pair the opened panel shows, in the same order and with
     * the same glyphs - the row used to carry only the jitter, so the other
     * half of the reading existed only for a row someone had expanded.
     *
     * A packet loss of zero is a measurement and the best one there is; only
     * null and undefined mean the provider never looked. Ookla is the only one
     * that does, so most histories carry rows of both kinds.
     *
     * Graded by the same two functions the panel uses, so one figure cannot
     * change colour between the row and the row opened. The colour goes on the
     * glyph and not on the number, which is how the three metrics beside it are
     * already read - a list of a hundred tests is scanned by icon colour.
     */
    const quality = [
        isMeasured(props.jitter) && {
            key: "jitter",
            icon: faWaveSquare,
            info: jitterInfo,
            label: t("info.jitter.title"),
            // Graded from the same 1-dp figure printed below it, as the ping's
            // colour is - see the pane's quality strip for why.
            level: jitterColour(jitterText),
            // A latency, printed at the one decimal the ping beside it uses:
            // it is stored with two, and stood next to a ping trimmed to one -
            // the same measurement in the same unit written two ways on one
            // line.
            text: printableFigure(jitterText) ? jitterText : NOT_MEASURED
        },
        // readableFigure, like the pane this row opens and the latest-test
        // card beside it: this chip prints the stored column raw, and a value
        // the colour grades as never-measured must not print "auto%" as a
        // reading.
        readableFigure(props.packetLoss) !== null && {
            key: "packetLoss",
            icon: faLinkSlash,
            info: packetLossInfo,
            label: t("info.packet_loss.title"),
            level: packetLossColour(props.packetLoss),
            text: `${props.packetLoss}%`
        }
    ].filter(Boolean);

    const fadeOut = () => {
        if (ref.current == null) return;
        ref.current.classList.add("speedtest-hidden");
        updateToast(t("test.deleted"), "green", faTrashCan);
        setTimeout(() => deleteTest(props.id), 300);
    }

    /**
     * The row only disappears once the server has actually deleted it.
     * deleteRequest hands back the raw response, so a refused delete used to
     * fade the test out and report success - it came back on the next refresh.
     *
     * And it asks first. This deleted on the click, and a measurement is of a
     * moment that does not come round again - there is no undo and no way to
     * restore one short of importing a backup of the whole history. The button
     * sits in the pane that opens directly beneath the row being read, which is
     * exactly where a misdirected click lands. Every other irreversible action
     * in the app already asks: removing a node and removing the password both
     * go through this same confirmation, and clearing the whole history makes
     * its button ask twice.
     */
    const removeTest = async () => {
        const confirmed = await alert.openConfirm(
            t("test.delete_confirm.title"),
            // Named by when it was taken, because the question is worth nothing
            // if the reader cannot tell which row it is about - and the row that
            // opened this pane is not necessarily the one they meant to open.
            <Trans components={{Bold: <span className="dialog-value"/>}}
                   values={{date: formatDateTime(props.time, preferences)}}>test.delete_confirm.description</Trans>,
            {
                buttonText: t("test.delete_confirm.yes"),
                danger: true
            }
        );

        if (!confirmed) return;

        try {
            await assertOk(await deleteRequest(`/speedtests/${props.id}`), "delete speedtest");
        } catch (e) {
            updateToast(e.message || t("dropdown.changes_unsaved"), "red", faExclamationTriangle);
            return;
        }

        fadeOut();
    }

    // Everything the row itself does not have space for, and the same pane the
    // statistics show for the latest test - it reads the stored row rather than
    // this component's props, so the two views cannot drift apart.
    const details = (
        <TestDetails test={props.test} previous={props.previous}
                     previousConnection={props.previousConnection}
                     className="speedtest-details">
            {/* previewMode as well as viewMode: the server refuses this delete
                on a demo, and `viewMode` does not stand in for it - the
                password middleware short-circuits before setting it, so it
                arrives undefined and every `!config.viewMode` gate is open.
                Without this the demo offered the button, asked the reader to
                confirm a deletion that cannot be undone, and then reported that
                it failed. */}
            {!config.viewMode && !config.previewMode && (
                <div className="detail-actions">
                    <button className="detail-delete" onClick={removeTest}>
                        <FontAwesomeIcon icon={faTrashCan}/> {t("test.delete")}
                    </button>
                </div>
            )}
        </TestDetails>
    );

    return (
        <div className={`speedtest-entry${expanded ? " speedtest-expanded" : ""}`} ref={ref}>
            {/* The detail panel deliberately sits outside this element and never
                carries the `speedtest` class: TestArea maps
                querySelectorAll('.speedtest') onto the test list by index to
                drive the floating date header, and a second match per row
                silently shifts every date after it. */}
            {/* This row was the only clickable card in the app that answered a
                keyboard, with the whole shape - role, tab stop, key handler and
                the nested-control guard - written out here. The nine cards on
                the statistics page and every node card had none of it. That is
                the same shape in `clickable` now; aria-expanded stays, because
                only this card has something to say about its own state. */}
            <div className="speedtest" aria-expanded={expanded}
                 {...clickable(() => setExpanded(!expanded))}>
                {/* Not a measurement, so not a verdict either - but the glyph
                    reads the grade its container publishes like every other one
                    on the row, so the row has to publish one. */}
                <div className="date" data-grade={failed ? "error" : "blue"}>
                    <FontAwesomeIcon icon={failed ? faInfo : faClockRotateLeft}
                                     className={"container-icon icon-" + (failed ? "error" : "blue")}/>
                    <h2 className="date-text">{timeString}</h2>
                    {/* Which target this row belongs to, on a list that mixes
                        them - TestArea passes it only then. The name rides on
                        the title so the dot is not colour alone; the pane the
                        row expands into spells it out. */}
                    {props.targetDot && (
                        <span className="target-dot speedtest-target-dot" title={props.targetDot.name}
                              role="img" aria-label={props.targetDot.name}
                              style={{background: props.targetDot.colour}}/>
                    )}
                </div>
                {/* A failed test says why here rather than showing three empty
                    columns that have to be expanded to mean anything. The
                    reason is one line; the unabridged output is in the panel. */}
                {failed ? (
                    <div className="speedtest-failure" data-grade="error">
                        <FontAwesomeIcon icon={faClose} className="speedtest-icon icon-error"/>
                        <h2 className="speedtest-failure-text" title={reason ?? props.error}>
                            {reason ?? t("test.unknown_error")}
                        </h2>
                    </div>
                ) : (
                    <>
                        {/* Each icon explains its measurement. Real buttons, not
                            svgs carrying a click handler: the row itself is
                            keyboard-operable, and these sit inside it, so as
                            bare svgs they were the one thing on the card a
                            keyboard could not reach at all. */}
                        {/* Marked when there is no grade to sit under it, so
                            the narrower layouts can give the ping both lines of
                            its column and centre it - level with the date,
                            rather than hanging above an empty half. */}
                        {/* Each measurement publishes its grade on its own
                            column, so any part of that column can be opted into
                            showing it - the glyph does today, and the figure
                            follows when the app is set to state it twice. See
                            the graded-value mixin. */}
                        <div className={"speedtest-row speedtest-ping"
                            + (props.bufferbloat ? "" : " speedtest-ping-alone")}
                             data-grade={props.pingLevel}>
                            <HelpButton label={t("info.ping.title")} onOpen={(event) => openInfo(event, pingInfo)}>
                                <FontAwesomeIcon icon={faPingPongPaddleBall}
                                                 className={"speedtest-icon icon-" + props.pingLevel}/>
                            </HelpButton>
                            <h2 className="speedtest-text">
                                <FigureWithUnit value={pingValue} unit={t("latest.ping_unit")}
                                                unitClass="speedtest-unit"/>
                                {quality.length > 0 && (
                                    <span className="quality-suffix">
                                        {quality.map(({key, icon, info, label, level, text}) => (
                                            <span key={key} className="quality-suffix-part">
                                                {/* Only the icon is the button: the
                                                    help cursor is the affordance,
                                                    and it must not promise that the
                                                    number is clickable. Outside the
                                                    button the value also stays
                                                    ordinary text - as button
                                                    content, the aria-label
                                                    swallowed it. */}
                                                <HelpButton label={label}
                                                            onOpen={(event) => openInfo(event, info)}>
                                                    <FontAwesomeIcon icon={icon}
                                                                     className={"quality-suffix-icon icon-" + level}/>
                                                </HelpButton>
                                                <span className="quality-suffix-value">{text}</span>
                                            </span>
                                        ))}
                                    </span>
                                )}
                            </h2>
                        </div>
                        {/* The wrapper is drawn whether or not there is a grade
                            to put in it. Grid items are placed in order, so a
                            column that renders nothing lets the download slide
                            into its track and every number below stops lining
                            up - which is the whole reason this list is a grid.

                            Left empty rather than filled with a dash: only
                            Ookla measures the latencies this is built from, so
                            on a mixed history the placeholder would be the
                            loudest thing in the column. */}
                        <div className="speedtest-row speedtest-bufferbloat">
                            {props.bufferbloat && (
                                /* The grade alone, where the other columns
                                   carry an icon, a number and a unit. It has
                                   never had a glyph anywhere in this interface
                                   - the letter is the glyph - and drawn as a
                                   number it took a full column's width to say
                                   one character's worth. The milliseconds it
                                   stands for follow it into the label, which is
                                   also where a screen reader finds the reading
                                   that the colour alone cannot give.

                                   The badge itself is the button here, unlike
                                   the metric icons: there the value beside the
                                   icon must not look clickable, and here the
                                   value is all there is. */
                                <HelpButton className="bufferbloat-button"
                                            label={`${t("info.bufferbloat.title")} ${props.bufferbloat.grade} · `
                                                + t("test.details.bufferbloat_value", {increase: props.bufferbloat.increase})}
                                            onOpen={(event) => openInfo(event, bufferbloatInfo)}>
                                    <span className={"bufferbloat-grade icon-"
                                        + bufferbloatColour(props.bufferbloat.grade)}>
                                        {props.bufferbloat.grade}
                                    </span>
                                    {/* Shown only once the row is a stack. A
                                        letter alone is a column heading the
                                        columns beside it explain; on a phone
                                        there are no columns, no pointer to
                                        hover for the title, and a green "A" on
                                        a line of its own says nothing. */}
                                    <span className="bufferbloat-increase">
                                        {t("test.details.bufferbloat_value", {increase: props.bufferbloat.increase})}
                                    </span>
                                </HelpButton>
                            )}
                        </div>
                        <div className="speedtest-row speedtest-download" data-grade={props.downLevel}>
                            <HelpButton label={t("info.down.title")} onOpen={(event) => openInfo(event, downloadInfo)}>
                                <FontAwesomeIcon icon={faArrowDown}
                                                 className={"speedtest-icon icon-" + props.downLevel}/>
                            </HelpButton>
                            <h2 className="speedtest-text">
                                <FigureWithUnit value={downValue} unit={speedUnit} unitClass="speedtest-unit"/>
                            </h2>
                        </div>
                        <div className="speedtest-row speedtest-upload" data-grade={props.upLevel}>
                            <HelpButton label={t("info.up.title")} onOpen={(event) => openInfo(event, uploadInfo)}>
                                <FontAwesomeIcon icon={faArrowUp}
                                                 className={"speedtest-icon icon-" + props.upLevel}/>
                            </HelpButton>
                            <h2 className="speedtest-text">
                                <FigureWithUnit value={upValue} unit={speedUnit} unitClass="speedtest-unit"/>
                            </h2>
                        </div>
                    </>
                )}
                <FontAwesomeIcon icon={faChevronDown} className="speedtest-chevron"
                                 title={t(expanded ? "test.details.hide" : "test.details.show")}/>
            </div>

            {expanded && details}
        </div>
    );
});

export default SpeedtestComponent;
