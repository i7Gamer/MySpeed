import React, {useState, useContext, useLayoutEffect, useMemo, useRef} from "react";
import {Dialog, DialogHeader, DialogBody, DialogFooter} from "@/common/contexts/Dialog";
import {FontAwesomeIcon} from "@fortawesome/react-fontawesome";
import {faCheck, faExclamationTriangle, faQuestionCircle, faBolt, faGauge, faClock, faLeaf, faSeedling, faChevronDown} from "@fortawesome/free-solid-svg-icons";
import {t} from "i18next";
import {assertOk, request, RequestError} from "@/common/utils/RequestUtil";
import {readStored} from "@/common/utils/Storage";
import {ConfigContext} from "@/common/contexts/Config";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {PreferencesContext} from "@/common/contexts/Preferences";
import {formatDateTime} from "@/common/utils/FormatUtil";
import SelectableOption, {SelectableList} from "@/common/components/SelectableOption";
import {CronExpressionParser} from "cron-parser";
import {useSyncOnOpen} from "@/common/hooks/useSyncOnOpen";
import {clickable} from "@/common/utils/Clickable";
import {firstRunOutsideWindow, usableZone} from "@/common/components/PauseDialog/quietHoursWindow";
import {CRON_PRESETS, DEFAULT_CRON, frequencyStateFrom} from "./frequencyState";
import {NodeContext} from "@/common/contexts/Node";
import {TargetsContext} from "@/common/contexts/Targets";
import {StatusContext} from "@/common/contexts/Status";
import {SchedulePreview} from "./SchedulePreview";
import "./styles.sass";

// The choices live in frequencyState.js, importable by tests; the icons are
// this file's clothing for them.
const PRESET_ICONS = {
    continuous: faBolt,
    frequent: faGauge,
    default: faClock,
    rare: faLeaf,
    really_rare: faSeedling
};

const PRESETS = CRON_PRESETS.map((preset) => ({...preset, icon: PRESET_ICONS[preset.id]}));

/**
 * Whether the expression describes a schedule at all, the quiet hours aside.
 *
 * Kept separate from the preview below: a window that happens to swallow every
 * occurrence of a perfectly good cron must not make it unsaveable, and the way
 * out of that is the quiet hours dialog rather than this one.
 */
const isCronValid = (cron) => {
    if (typeof cron !== "string" || cron.length > 255 || cron.trim().split(/\s+/).length !== 5) return false;
    try {
        CronExpressionParser.parse(cron).next();
        return true;
    } catch {
        return false;
    }
};

/**
 * When a test would actually run next, or null if the window swallows them all.
 *
 * Quiet-aware because the scheduler is: server/tasks/timer.js steps over the
 * occurrences inside the window, since runTask refuses them, and the status bar
 * counts down to what it answers. A bare next() here announced 00:00 to an
 * operator whose quiet hours ran to 08:00 - disagreeing with the countdown on
 * the same screen about a test that was never going to happen.
 */
const getNextRunDate = (cron, quietStart, quietEnd, timezone) => {
    try {
        /*
         * Parsed in the configured zone, not only filtered in it. The scheduler
         * hands the same zone to node-schedule (upstream #1115), so "0 3 * * *"
         * is three in the morning there - and generating the occurrences on the
         * browser clock and then stepping over them in the zone would announce
         * the right kind of moment on the wrong day's clock.
         *
         * An unusable value - the sentinel, or the `undefined` that arrives when
         * /api/config withheld the key from an untrusted reader - has to mean the
         * browser clock rather than an exception, since the catch below would
         * turn one into "no next run at all".
         */
        const schedule = CronExpressionParser.parse(cron, usableZone(timezone) ? {tz: timezone} : undefined);

        return firstRunOutsideWindow(() => schedule.next().toDate(), quietStart, quietEnd, timezone);
    } catch {
        return null;
    }
};

export const FrequencyDialog = ({open, onClose}) => {
    const [config, reloadConfig] = useContext(ConfigContext);
    const node = useContext(NodeContext)[2] ?? readStored("currentNode") ?? null;
    const displayedNode = useRef(node);
    useLayoutEffect(() => {
        displayedNode.current = node;
        // Once this has unmounted it no longer knows: null leaves the choice
        // to the stored selection. Nodes are switched on a page without it.
        return () => { displayedNode.current = null; };
    }, [node]);
    const {targets} = useContext(TargetsContext);
    const paused = useContext(StatusContext)[0]?.paused;
    const updateToast = useContext(ToastNotificationContext);
    const [preferences] = useContext(PreferencesContext);

    // Placeholders until the dialog opens: the stored values are read at that
    // moment, not at mount. This component mounts with the header, and on an
    // instance with read-level access the header first mounts against the
    // visitor config - which omits cron and scheduleOffset entirely, so a
    // mount-time capture showed defaults over the stored schedule for the
    // whole session. See useSyncOnOpen.
    const [selected, setSelected] = useState("default");
    const [customCron, setCustomCron] = useState(DEFAULT_CRON);
    const [scheduleOffset, setScheduleOffset] = useState(false);
    const [showAdvanced, setShowAdvanced] = useState(false);
    const [saving, setSaving] = useState(false);
    const [completed, setCompleted] = useState(false);
    const [review, setReview] = useState(null);

    useSyncOnOpen(open, () => {
        const state = frequencyStateFrom(config);
        setReview(null);
        setCompleted(false);
        setSelected(state.selected);
        setCustomCron(state.customCron);
        setScheduleOffset(state.scheduleOffset);
        setShowAdvanced(state.showAdvanced);
    });

    const handlePresetClick = (preset) => {
        if (saving) return;
        setReview(null);
        setSelected(preset.id);
        setCustomCron(preset.cron);
    };

    const toggleScheduleOffset = () => !saving && setScheduleOffset(!scheduleOffset);

    const handleSave = async (close) => {
        if (saveBlocked) return;
        const cronValue = selected === "custom" ? customCron : PRESETS.find(p => p.id === selected)?.cron;
        if (!cronValue || !isCronValid(cronValue)) return;

        // A selection change while the cron response is pending must not
        // send its offset to another instance. Null explicitly means local.
        const options = {node};
        setReview(null);
        setSaving(true);
        try {
            const cron = await request("/config/cron", "PATCH", {value: cronValue}, {}, options);
            // A committed cron still leaves the offset to save. Keep the
            // original response for assertOk to surface any other refusal.
            const refusal = cron.ok ? null : await cron.clone().json().catch(() => null);
            const schedulePending = refusal?.committed === true && refusal.scheduleApplied === false;
            if (!schedulePending) await assertOk(cron, "cron");
            await assertOk(await request("/config/scheduleOffset", "PATCH",
                {value: scheduleOffset ? "true" : "false"}, {}, options), "scheduleOffset");

            if (schedulePending) updateToast(t("update.frequency_schedule_pending"), "orange", faExclamationTriangle);
            else updateToast(t("dropdown.changes_applied"), "green", faCheck);
            // The closing animation leaves the dialog mounted for another
            // render. Do not start a fresh preview of the saved draft.
            setCompleted(true);
            close();
        } catch (e) {
            updateToast(e instanceof RequestError ? e.message : t("dropdown.changes_unsaved"), "red");
        } finally {
            setSaving(false);
            // Either way: a partial save has to show up, or the dialog re-opens
            // on a schedule that is no longer the stored one. Named, because the
            // stored selection can be another tab's, and read now, because this
            // tab may have moved on while the save was pending.
            reloadConfig({node: displayedNode.current});
        }
    };

    const isCustomValid = selected !== "custom" || isCronValid(customCron);

    const forecastKey = open && JSON.stringify([node, selected, customCron, scheduleOffset,
        config.cron, config.scheduleOffset, config.quietHoursStart, config.quietHoursEnd, config.timezone, paused,
        targets?.map(({id, provider, enabled, iperfUdp, iperfDuration, iperfStreams, iperfBitrate}) =>
            [id, provider, enabled, iperfUdp, iperfDuration, iperfStreams, iperfBitrate])]);
    // Forget the old decision even on a quick A → B → A node switch.
    if (review && review.key !== forecastKey) setReview(null);
    // Presets still save immediately. For custom expressions v5 acceptance
    // alone is not enough: an unarmable rule would silently fall back to
    // hourly. Never treat a failed preview or a legacy response as approval.
    const saveBlocked = saving || completed || !isCustomValid || !open || config.viewMode || config.previewMode
        || (selected === "custom" && review?.key !== forecastKey)
        || (review?.key === forecastKey && !review.valid);

    return (
        <Dialog open={open} onClose={onClose} className="frequency-dialog">
            {({close}) => (
                <>
                    <DialogHeader onClose={close}>{t("update.cron_title")}</DialogHeader>
                    <DialogBody>
                        <div className="frequency-content">
                            <SelectableList>
                                {PRESETS.map(preset => (
                                    <SelectableOption key={preset.id}
                                        icon={preset.icon}
                                        title={t(`options.cron.${preset.id}`)}
                                        description={t(`options.cron.${preset.id}_desc`)}
                                        active={selected === preset.id}
                                        onClick={() => handlePresetClick(preset)}/>
                                ))}
                            </SelectableList>
                            
                            <button 
                                className={`frequency-advanced-toggle${showAdvanced ? " frequency-advanced-open" : ""}`}
                                onClick={() => setShowAdvanced(!showAdvanced)}
                            >
                                <span>{t("update.custom_cron")}</span>
                                <FontAwesomeIcon icon={faChevronDown}/>
                            </button>
                            
                            {showAdvanced && (
                                <div className="frequency-custom">
                                    <div className="frequency-custom-input">
                                        <input type="text" 
                                            className={`dialog-input frequency-input${selected === "custom" && !isCustomValid ? " input-error" : ""}`}
                                            value={customCron} 
                                            disabled={saving}
                                            onChange={(e) => { setReview(null); setCustomCron(e.target.value); setSelected("custom"); }}
                                            aria-label={t("update.custom_cron")}
                                            placeholder="0 * * * *"/>
                                        {/* FontAwesome renders its svg aria-hidden, so an
                                            icon-only link announces as nothing at all - the
                                            same gap the two dialog close buttons carry a
                                            label for. */}
                                        <a href="https://crontab.guru/" target="_blank" rel="noreferrer"
                                           className="frequency-help" aria-label={t("update.cron_help")}>
                                            <FontAwesomeIcon icon={faQuestionCircle}/>
                                        </a>
                                    </div>
                                </div>
                            )}
                            
                            {/* The shared key handling, with the role a toggle
                                actually has - clickable() spells "button",
                                and this reports a state rather than firing an
                                action, so a reader is told whether it is on.
                                As a bare div with an onClick it was the one
                                control in this dialog a keyboard could not
                                reach: the presets are SelectableOption and the
                                disclosure above is a real button. */}
                            <div className="frequency-option" {...clickable(toggleScheduleOffset)}
                                 role="switch" aria-checked={scheduleOffset}>
                                <div className={`frequency-toggle${scheduleOffset ? " frequency-toggle-active" : ""}`}>
                                    <div className="frequency-toggle-knob"/>
                                </div>
                                <div className="frequency-option-text">
                                    <h3>{t("update.schedule_offset")}</h3>
                                    <p>{t("update.schedule_offset_desc")}</p>
                                </div>
                            </div>
                            {open && !saving && !completed && !config.viewMode && !config.previewMode && (
                                isCustomValid ? (
                                    <SchedulePreview key={forecastKey} draftKey={forecastKey} cron={customCron} node={node}
                                        offset={scheduleOffset} preferences={preferences} onReview={setReview}
                                        legacy={selected !== "custom" && usableZone(config.timezone) && (
                                            <LegacyPreview open={open} customCron={customCron} config={config}
                                                preferences={preferences}/>
                                        )}/>
                                ) : <p className="schedule-preview" role="status">{t("update.preview.invalid")}</p>
                            )}
                        </div>
                    </DialogBody>
                    <DialogFooter>
                        <button className="dialog-btn" onClick={() => handleSave(close)} disabled={saveBlocked}>
                            {saving ? t("dialog.saving") : t("dialog.save")}
                        </button>
                    </DialogFooter>
                </>
            )}
        </Dialog>
    );
};

// A node predating the dry run can only offer the original single estimate.
// Keep that approximation clearly labelled, and only with a known node zone.
const LegacyPreview = ({open, customCron, config, preferences}) => {
    const nextRunDate = useMemo(
        () => open ? getNextRunDate(customCron, config.quietHoursStart, config.quietHoursEnd,
            config.timezone) : null,
        [open, customCron, config.quietHoursStart, config.quietHoursEnd, config.timezone]);
    const nextRun = nextRunDate ? formatDateTime(nextRunDate, preferences) : null;

    return nextRun && <p className="frequency-next-run">{t("update.cron_next_test")} ≈ {nextRun}</p>;
};
