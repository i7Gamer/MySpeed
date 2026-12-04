import React, {useCallback, useContext, useEffect, useRef, useState} from "react";
import {Dialog, DialogHeader, DialogBody, DialogFooter} from "@/common/contexts/Dialog";
import {FontAwesomeIcon} from "@fortawesome/react-fontawesome";
import {faExclamationTriangle, faInfinity, faClock, faMugHot, faMoon, faChevronDown} from "@fortawesome/free-solid-svg-icons";
import {t} from "i18next";
import {assertOk, postRequest, request, RequestError} from "@/common/utils/RequestUtil";
import {readStored} from "@/common/utils/Storage";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {ConfigContext} from "@/common/contexts/Config";
import {NodeContext} from "@/common/contexts/Node";
import {isLocalNode, LOCAL_NODE} from "@/common/contexts/Node/nodeSelection";
import SelectableOption, {SelectableList} from "@/common/components/SelectableOption";
import NumberField from "@/common/components/NumberField";
import TimeField from "@/common/components/TimeField";
import {useDialogSession} from "@/common/hooks/useDialogSession";
import {
    carriesWindow, quietHoursValues, storedTimeToInput, windowProblem
} from "@/common/components/PauseDialog/quietHoursWindow";
import {
    TIMEZONE_OFF, storedTimezoneToInput, timezoneOptions
} from "@/common/components/PauseDialog/timezoneChoice";
import "./styles.sass";

const QUIET_HOURS_PATH = "/config/quietHours";
const MISSING_QUIET_HOURS_ROUTE = Symbol("missing quiet-hours route");

const readQuietHours = async (node) => {
    try {
        const response = await request(QUIET_HOURS_PATH, "GET", {}, {}, {node, cache: "no-store"});
        // An older MySpeed answers with its API's missing-route JSON. A
        // gateway's error page or a failed request cannot revoke a prior probe.
        if (response.status === 404 && (await response.json())?.message === "Route not found")
            return MISSING_QUIET_HOURS_ROUTE;
        if (!response.ok) return null;

        const stored = await response.json();
        return stored?.atomicQuietHours === true && carriesWindow(stored) && typeof stored.timezone === "string"
            ? stored : null;
    } catch {
        // An older node, a proxy, or a failed probe cannot vouch for a save.
        return null;
    }
};

const PRESETS = [
    {id: "manual", hours: null, icon: faInfinity},
    {id: "short", hours: 1, icon: faMugHot},
    {id: "medium", hours: 6, icon: faClock},
    {id: "long", hours: 12, icon: faMoon}
];

export const PauseDialog = ({open, onClose, onPause}) => {
    const updateToast = useContext(ToastNotificationContext);
    const [, reloadConfig] = useContext(ConfigContext);
    const currentNode = useContext(NodeContext)?.[2] ?? LOCAL_NODE;
    const [selected, setSelected] = useState("manual");
    const [customHours, setCustomHours] = useState("");
    const [showCustom, setShowCustom] = useState(false);

    // A pause is a one-shot; the quiet hours are the standing version of it,
    // which is what both upstream requests actually asked for - having to set a
    // pause again every evening is why neither was answered by pausing.
    const [showQuiet, setShowQuiet] = useState(false);
    const [quietStart, setQuietStart] = useState("");
    const [quietEnd, setQuietEnd] = useState("");
    const [savingQuiet, setSavingQuiet] = useState(false);
    const quietWritePending = useRef(false);
    const quietSession = useDialogSession(open && showQuiet, currentNode);
    const [probeResult, setProbeResult] = useState(null);
    const [probeAttempt, setProbeAttempt] = useState(0);
    // The same lock the quiet-hours button above carries: a double-click sent
    // two POST /speedtests/pause, and the second could trip the route's rate
    // limit into a red toast for an action that succeeded.
    const [savingPause, setSavingPause] = useState(false);

    // The clock both the window above and the cron are judged on. It lives here
    // rather than in a settings page of its own because these are the hours it
    // decides the meaning of: "no tests between 23:00 and 07:00" says nothing
    // until something says whose 23:00.
    const [timezone, setTimezone] = useState(TIMEZONE_OFF);

    const showStoredWindow = useCallback((stored) => {
        setQuietStart(storedTimeToInput(stored.quietHoursStart));
        setQuietEnd(storedTimeToInput(stored.quietHoursEnd));
        setTimezone(storedTimezoneToInput(stored.timezone));
    }, []);

    useEffect(() => {
        if (!quietSession.active) return;
        let current = true;
        readQuietHours(quietSession.scope).then(result => {
            if (!current || !quietSession.active) return;
            const stored = result === MISSING_QUIET_HOURS_ROUTE ? null : result;
            if (stored) showStoredWindow(stored);
            setProbeResult({session: quietSession, attempt: probeAttempt, stored});
        });
        return () => { current = false; };
    }, [quietSession, probeAttempt, showStoredWindow]);

    // Do not inherit another node's capabilities or draft while its answer
    // is loading, even when the user switches back to an earlier selection.
    const probe = probeResult?.session === quietSession && probeResult.attempt === probeAttempt
        ? probeResult : null;
    const zones = probe?.stored ? timezoneOptions(probe.stored.timezone) : [];
    const quietProblem = windowProblem(quietStart, quietEnd);

    const saveQuietHours = async () => {
        if (!quietSession.active || !probe?.stored || quietProblem || quietWritePending.current) return;

        const node = quietSession.scope;
        quietWritePending.current = true;
        setSavingQuiet(true);
        try {
            const response = await assertOk(await request(QUIET_HOURS_PATH, "PATCH", {
                ...quietHoursValues(quietStart, quietEnd), timezone
            }, {}, {node}), "update quiet hours");
            const {scheduleApplied} = await response.json();
            if (!quietSession.active) return;
            if (typeof scheduleApplied !== "boolean") throw new Error("Missing schedule result");
            if (!scheduleApplied)
                updateToast(t("update.quiet_hours_schedule_pending"), "orange", faExclamationTriangle);
            else
                updateToast(t("update.quiet_hours_saved"), "green", faMoon);
        } catch (e) {
            if (!quietSession.active) return;
            updateToast(e instanceof RequestError ? e.message : t("dropdown.changes_unsaved"),
                "red", faExclamationTriangle);

            // A reply can be lost after commit. Verify against the same node;
            // never fall back to sequential legacy writes after any error.
            const stored = await readQuietHours(node);
            if (!quietSession.active) return;
            if (stored === MISSING_QUIET_HOURS_ROUTE)
                setProbeResult({...probe, stored: null});
            else if (stored)
                showStoredWindow(stored);
        } finally {
            quietWritePending.current = false;
            setSavingQuiet(false);
            // A config reload uses the live selection. Do not refresh a
            // different node as a side effect of this one finishing.
            const selectedNode = readStored("currentNode");
            if (quietSession.active && String(isLocalNode(selectedNode) ? LOCAL_NODE : selectedNode) === String(node))
                reloadConfig();
        }
    };

    const handleSave = async (close) => {
        if (savingPause) return;

        const preset = PRESETS.find(p => p.id === selected);

        // Checked, not assumed: postRequest hands back the raw Response, so a
        // refused pause used to close the dialog as if the schedule had stopped.
        const pause = async (resumeIn) => assertOk(await postRequest("/speedtests/pause", {resumeIn}), "pause");

        setSavingPause(true);
        try {
            if (selected === "custom") {
                if (customHours && parseFloat(customHours) > 0) {
                    await pause(parseFloat(customHours));
                } else {
                    return;
                }
            } else if (preset.hours === null) {
                await pause(0);
            } else {
                await pause(preset.hours);
            }
        } catch (e) {
            updateToast(e instanceof RequestError ? e.message : t("dropdown.changes_unsaved"),
                "red", faExclamationTriangle);
            return;
        } finally {
            setSavingPause(false);
        }

        onPause?.();
        close();
    };

    const isCustomValid = selected !== "custom" || (customHours && parseFloat(customHours) > 0);

    return (
        <Dialog open={open} onClose={onClose} className="pause-dialog">
            {({close}) => (
                <>
                    <DialogHeader onClose={close}>{t("update.pause_title")}</DialogHeader>
                    <DialogBody>
                        <div className="pause-content">
                            <SelectableList>
                                {PRESETS.map(preset => (
                                    <SelectableOption key={preset.id}
                                                      icon={preset.icon}
                                                      title={t(`pause.${preset.id}`)}
                                                      description={t(`pause.${preset.id}_desc`)}
                                                      active={selected === preset.id}
                                                      onClick={() => setSelected(preset.id)}/>
                                ))}
                            </SelectableList>
                            
                            <button 
                                type="button"
                                className={`pause-custom-toggle${showCustom ? " pause-custom-open" : ""}`}
                                onClick={() => setShowCustom(!showCustom)}
                            >
                                <span>{t("pause.custom")}</span>
                                <FontAwesomeIcon icon={faChevronDown}/>
                            </button>
                            
                            {showCustom && (
                                <div className="pause-custom">
                                    {/* The one field here where a step is worth
                                        drawing: half an hour at a time is how
                                        this is actually set. */}
                                    <NumberField stepper
                                                 ariaLabel={`${t("pause.custom")} (${t("update.hours")})`}
                                                 className={`dialog-input pause-input${selected === "custom" && !isCustomValid ? " input-error" : ""}`}
                                                 value={customHours}
                                                 onChange={(hours) => {
                                                     setCustomHours(hours);
                                                     setSelected("custom");
                                                 }}
                                                 placeholder={t("update.hours")}
                                                 min={0.1}
                                                 step={0.5}/>
                                </div>
                            )}

                            {/* The standing version of a pause: the same hours
                                every day, without having to set it again. */}
                            <button
                                type="button"
                                className={`pause-custom-toggle${showQuiet ? " pause-custom-open" : ""}`}
                                onClick={() => setShowQuiet(!showQuiet)}
                            >
                                <span>{t("pause.quiet_hours")}</span>
                                <FontAwesomeIcon icon={faChevronDown}/>
                            </button>

                            {showQuiet && !probe && (
                                <p className="pause-quiet-hint" role="status" aria-busy="true">
                                    {t("pause.quiet_hours")}…
                                </p>
                            )}
                            {showQuiet && probe && !probe.stored && (
                                <div className="pause-custom">
                                    <p className="pause-quiet-hint" role="status">{t("pause.quiet_hours_unavailable")}</p>
                                    <button type="button" className="dialog-btn"
                                            onClick={() => setProbeAttempt(attempt => attempt + 1)}>
                                        {t("dialog.retry")}
                                    </button>
                                </div>
                            )}
                            {showQuiet && probe?.stored && (
                                <div className="pause-custom">
                                    <p className="pause-quiet-hint">{t("pause.quiet_hours_desc")}</p>
                                    <div className="pause-quiet-range">
                                        {/* The label names the field, so TimeField
                                            is handed that name rather than
                                            translating one of its own - see the
                                            note on its ariaLabel. */}
                                        <label>
                                            <span>{t("pause.quiet_from")}</span>
                                            <TimeField value={quietStart} ariaLabel={t("pause.quiet_from")}
                                                       className={`dialog-input pause-input${quietProblem === "start" ? " input-error" : ""}`}
                                                       onChange={setQuietStart}/>
                                        </label>
                                        <label>
                                            <span>{t("pause.quiet_until")}</span>
                                            <TimeField value={quietEnd} ariaLabel={t("pause.quiet_until")}
                                                       className={`dialog-input pause-input${["end", "same"].includes(quietProblem) ? " input-error" : ""}`}
                                                       onChange={setQuietEnd}/>
                                        </label>
                                    </div>
                                    <label className="pause-quiet-timezone">
                                        <span>{t("pause.timezone")}</span>
                                        <span className="select-wrap">
                                            <select className="dialog-input select-field timezone-select"
                                                    aria-label={t("pause.timezone")}
                                                    value={timezone}
                                                    onChange={(e) => setTimezone(e.target.value)}>
                                                {/* The sentinel is offered by what it
                                                    means, not by its stored spelling:
                                                    "none" names nothing to a reader. */}
                                                <option value={TIMEZONE_OFF}>{t("pause.timezone_server")}</option>
                                                {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
                                            </select>
                                        </span>
                                    </label>
                                    <p className="pause-quiet-hint">{t("pause.timezone_desc")}</p>
                                    <button type="button" className="dialog-btn pause-quiet-save"
                                            onClick={saveQuietHours} disabled={!!quietProblem || savingQuiet}>
                                        {t("dialog.save")}
                                    </button>
                                </div>
                            )}
                        </div>
                    </DialogBody>
                    <DialogFooter>
                        <button type="button" className="dialog-btn" onClick={() => handleSave(close)}
                                disabled={!isCustomValid || savingPause}>
                            {t("update.pause")}
                        </button>
                    </DialogFooter>
                </>
            )}
        </Dialog>
    );
};
