import React, {useContext, useEffect, useLayoutEffect, useRef, useState} from "react";
import {downloadRequest, request} from "@/common/utils/RequestUtil";
import {chooseAndReadJson} from "@/common/utils/FileImport";
import {restoreHistoryFile} from "@/common/utils/HistoryRestore";
import {SpeedtestContext} from "@/common/contexts/Speedtests";
import {ConfigContext} from "@/common/contexts/Config";
import {useAlert} from "@/common/contexts/Alert";
import {useStorageSession} from "../useStorageSession";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {t} from "i18next";
import {FontAwesomeIcon} from "@fortawesome/react-fontawesome";
import {faFileExport, faFileImport, faTrashCan, faChartLine, faClockRotateLeft, faCheck, faArrowLeft} from "@fortawesome/free-solid-svg-icons";
import {EXPORT_FORMATS, RETENTION_DAYS_PLACEHOLDER} from "@/common/utils/InvariantText";
import {formatWithUnit, NOT_MEASURED} from "@/common/utils/FormatUtil";

/**
 * The longest history the server will keep. The same number controller/
 * config.js refuses a larger retention with, kept here because the bundle must
 * not carry the server - tests/client/retentionParity.test.js holds the copy to
 * the original, the way the tuning bounds are held.
 */
export const MAX_RETENTION_DAYS = 10000;

const RETENTION_PRESETS = [
    {id: "week", days: 7},
    {id: "month", days: 30},
    {id: "quarter", days: 90},
    {id: "half_year", days: 180},
    {id: "year", days: 365},
    {id: "forever", days: 0}
];

const matchPreset = (days) => RETENTION_PRESETS.find(p => p.days === days)?.id || "custom";

export default ({open, subscribeToClosing, isDisplayed, tests, close}) => {
    const session = useStorageSession(open, subscribeToClosing);
    // A new instance never inherits a confirmation, a draft or a pending picker.
    return <HistoryTab key={`${session.scope}:${open}`} session={session} isDisplayed={isDisplayed}
                       tests={tests} close={close}/>;
};

const HistoryTab = ({session, isDisplayed, tests, close}) => {
    const node = session.scope;
    const [deleteWarning, setDeleteWarning] = useState(false);
    const [importing, setImporting] = useState(false);
    const importButton = useRef(null);
    const returnImportFocus = useRef(false);
    // Both actions below replace the history rather than add to it, so neither
    // can be reconciled by a refresh of the newest page: an empty answer used
    // to be read as "nothing to do", and an import appends older rows that page
    // never sees. A full reload is the only honest answer to either.
    const {reloadTests} = useContext(SpeedtestContext);
    const [config, reloadConfig, , configNode = node] = useContext(ConfigContext);
    const retentionReady = configNode === node;
    const {openConfirm} = useAlert();
    const updateToast = useContext(ToastNotificationContext);

    const initialDays = Number(config?.retentionDays ?? "365");
    const [retentionSelected, setRetentionSelected] = useState(matchPreset(initialDays));
    const [retentionCustom, setRetentionCustom] = useState(String(initialDays));
    const [savingRetention, setSavingRetention] = useState(false);

    // The previous instance's config can still be in context while the
    // selection changes. Don't offer its retention as this instance's policy.
    useEffect(() => {
        if (session.active && !retentionReady && configNode !== null) reloadConfig({node});
    }, [session, retentionReady, configNode, reloadConfig, node]);

    useLayoutEffect(() => {
        setRetentionSelected(matchPreset(initialDays));
        setRetentionCustom(String(initialDays));
    }, [initialDays, retentionReady]);

    const handleSelectChange = (value) => {
        setRetentionSelected(value);
        if (value === "custom") {
            setRetentionCustom(String(initialDays));
        }
    };

    const exitCustomMode = () => {
        const savedPreset = matchPreset(initialDays);
        const target = savedPreset === "custom" ? "year" : savedPreset;
        setRetentionSelected(target);
        setRetentionCustom(String(initialDays));
    };

    // A number input accepts exponents and fractions. Never turn a prefix
    // such as the 1 in "1e3" into a one-day retention policy.
    const currentRetentionDays = retentionSelected === "custom"
        ? (/^[0-9]+$/.test(retentionCustom) ? Number(retentionCustom) : NaN)
        : RETENTION_PRESETS.find(p => p.id === retentionSelected)?.days;

    const isRetentionValid = Number.isSafeInteger(currentRetentionDays)
        && currentRetentionDays >= 0 && currentRetentionDays <= MAX_RETENTION_DAYS;

    const isRetentionDirty = String(currentRetentionDays) !== String(initialDays);

    const saveRetention = async () => {
        if (!session.active || !retentionReady || !isRetentionValid || savingRetention) return;
        setSavingRetention(true);
        // request *rejects* on a dropped connection or its ten second
        // abort rather than answering a non-ok response, and the rejection
        // escaped a bare onClick - so the flag was never cleared and no toast
        // appeared. The button sat disabled reading "Saving..." until the tab
        // unmounted, while every sibling mutation here reported the failure.
        const res = await request("/config/retentionDays", "PATCH",
            {value: String(currentRetentionDays)}, {}, {node}).catch(() => null);
        // Saved whether or not the dialog is still open.
        if (res?.ok && (session.active || isDisplayed(node))) reloadConfig({node});
        if (!session.active) return;
        setSavingRetention(false);
        if (res?.ok) {
            updateToast(t("storage.retention_saved"), "green", faCheck);
        } else {
            updateToast(t("dropdown.changes_unsaved"), "red");
        }
    };

    // Every action below answers with a toast either way: the helpers hand
    // back the raw response, and a refused delete used to report "history
    // cleared" over a table the server had left untouched.
    const deleteHistory = () => {
        if (!session.active) return;
        if (!deleteWarning) {
            setDeleteWarning(true);
            return;
        }

        setDeleteWarning(false);
        request("/storage/tests/history", "DELETE", {}, {}, {node}).then((res) => {
            // The rows are gone whether or not the dialog is still open.
            if (res.ok) reloadTests({node});
            if (!session.active) return;
            if (!res.ok) return updateToast(t("dropdown.changes_unsaved"), "red");

            updateToast(t("storage.history_cleared"), "green", faTrashCan);
            close();
        }).catch(() => {
            if (session.active) updateToast(t("dropdown.changes_unsaved"), "red");
        });
    }

    const downloadHistory = (type) => {
        if (!session.active) return;
        downloadRequest(`/storage/tests/history/${type}`, {}, {}, null, {node, signal: session.signal}).then(() => {
            if (!session.active) return;
            updateToast(t("storage.tests_exported"), "green", faFileExport);
            close();
        }).catch((error) => {
            if (session.active) updateToast(error.message || t("dropdown.changes_unsaved"), "red");
        });
    }

    useEffect(() => {
        // The normal trigger is disabled while it owns the picker/confirmation.
        // Restore keyboard focus on dismissal after the button is enabled.
        if (!importing && returnImportFocus.current) {
            returnImportFocus.current = false;
            importButton.current?.focus();
        }
    }, [importing]);

    const importHistory = async () => {
        if (!session.active || importing) return;
        // The file picker can outlive the shared node preference. The
        // initiating tab's displayed selection owns this restore.
        setImporting(true);
        try {
            const data = await chooseAndReadJson();
            if (data === null || !session.active) return;
            let result = await restoreHistoryFile(data, node, undefined, session.signal);
            if (result.state === "confirmation-required") {
                if (!session.active) return;
                const repeat = result.confirmation.state === "acknowledged";
                const label = repeat ? t("storage.import_again") : t("storage.import_resume");
                const description = repeat ? t("storage.import_again_warning") : t("storage.import_resume_desc");
                const confirmed = await openConfirm(label, description, {
                    buttonText: label, danger: repeat, defaultToCancel: repeat, dismissSignal: session.signal
                });
                if (!session.active) return;
                if (confirmed !== true) {
                    returnImportFocus.current = true;
                    return;
                }
                result = await restoreHistoryFile(data, node, result.confirmation, session.signal);
            }
            const {state, total, imported, skipped} = result;
            // Once sent, a restore finishes without its dialog.
            if (state === "complete" && imported) reloadTests({node});
            if (!session.active) return;
            if (state === "confirmation-expired") {
                returnImportFocus.current = session.active;
                return updateToast(t("storage.import_confirmation_expired"), "orange");
            }
            if (state === "unsupported") return updateToast(t("storage.import_test_update_required"), "red");
            if (state === "storage-unavailable")
                return updateToast(t("storage.import_test_storage_required"), "red");
            if (state === "unconfirmed" || state === "running")
                return updateToast(t("storage.import_test_retry"), "orange");
            if (state !== "complete" || (total && !imported))
                return updateToast(t("storage.import_test_error"), "red");

            updateToast(skipped
                    ? t("storage.tests_imported_partial", {imported, skipped})
                    : t("storage.tests_imported"),
                skipped ? "orange" : "green", faFileImport);
            close();
        } catch {
            if (session.active) updateToast(t("storage.import_test_error"), "red");
        } finally {
            if (session.active) setImporting(false);
        }
    }


    return (
        <>
            <div className="storage-row">
                <div className="storage-row-label">
                    <FontAwesomeIcon icon={faChartLine}/>
                    <h3>{t("storage.stored_tests")}</h3>
                </div>
                {/* Through formatWithUnit: a refused /storage hands in null,
                    which is "not known", not "0 tests". */}
                <p className="storage-row-value">{formatWithUnit(tests, t("storage.tests"))}</p>
            </div>

            <div className="storage-row">
                <div className="storage-row-label">
                    <FontAwesomeIcon icon={faClockRotateLeft}/>
                    <h3 title={t("storage.retention_desc")}>{t("storage.retention")}</h3>
                </div>
                {!retentionReady ? <p className="storage-row-value">{NOT_MEASURED}</p> :
                <div className="storage-row-actions storage-retention-controls">
                    {retentionSelected === "custom" ? (
                        <>
                            <button
                                type="button"
                                className="storage-icon-btn"
                                onClick={exitCustomMode}
                                title={t("storage.retention_back")}
                                aria-label={t("storage.retention_back")}
                            >
                                <FontAwesomeIcon icon={faArrowLeft}/>
                            </button>
                            <div className="storage-input-wrap">
                                <input
                                    type="number"
                                    aria-label={`${t("storage.retention")} (${t("storage.retention_days_suffix")})`}
                                    min="0"
                                    max={String(MAX_RETENTION_DAYS)}
                                    className={`storage-input${!isRetentionValid ? " input-error" : ""}`}
                                    value={retentionCustom}
                                    onChange={(e) => setRetentionCustom(e.target.value)}
                                    placeholder={RETENTION_DAYS_PLACEHOLDER}
                                    autoFocus
                                />
                                <span className="storage-input-suffix">{t("storage.retention_days_suffix")}</span>
                            </div>
                        </>
                    ) : (
                        <div className="storage-retention-select-wrap select-wrap">
                            {/* The heading is in a sibling div, so nothing associates it
                                with this control: it announced "1 year" without ever
                                saying what was set to a year. */}
                            <select
                                className="storage-select select-field"
                                value={retentionSelected}
                                aria-label={t("storage.retention")}
                                onChange={(e) => handleSelectChange(e.target.value)}
                            >
                                {RETENTION_PRESETS.map(p => (
                                    <option key={p.id} value={p.id}>{t(`storage.retention_options.${p.id}`)}</option>
                                ))}
                                <option value="custom">{t("storage.retention_options.custom")}</option>
                            </select>
                        </div>
                    )}
                    <button
                        className="dialog-btn"
                        onClick={saveRetention}
                        disabled={savingRetention || !isRetentionValid || !isRetentionDirty}
                    >
                        {savingRetention ? t("dialog.saving") : t("dialog.save")}
                    </button>
                </div>}
            </div>

            <div className="storage-row">
                <div className="storage-row-label">
                    <FontAwesomeIcon icon={faFileExport}/>
                    <h3>{t("storage.export_tests")}</h3>
                </div>
                <div className="storage-row-actions">
                    <button className="dialog-btn" onClick={() => downloadHistory("csv")}>
                        {EXPORT_FORMATS.csv}</button>
                    <button className="dialog-btn" onClick={() => downloadHistory("json")}>
                        {EXPORT_FORMATS.json}</button>
                </div>
            </div>

            <div className="storage-row">
                <div className="storage-row-label">
                    <FontAwesomeIcon icon={faFileImport}/>
                    <h3>{t("storage.import_tests")}</h3>
                </div>
                <div className="storage-row-actions">
                    <button ref={importButton} className="dialog-btn" disabled={importing} onClick={importHistory}>
                        {t("storage.import")}
                    </button>
                </div>
            </div>

            <div className="storage-row">
                <div className="storage-row-label">
                    <FontAwesomeIcon icon={faTrashCan}/>
                    <h3>{t("storage.clear_history")}</h3>
                </div>
                <div className="storage-row-actions">
                    <button className="dialog-btn dialog-secondary" disabled={importing} onClick={deleteHistory}>
                        {deleteWarning ? t("storage.confirm_delete") : t("storage.delete")}</button>
                </div>
            </div>
        </>
    )
}
