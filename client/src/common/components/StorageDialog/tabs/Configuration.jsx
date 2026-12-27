import React, {useContext, useState} from "react";
import {downloadRequest, request} from "@/common/utils/RequestUtil";
import {readStored} from "@/common/utils/Storage";
import {ConfigContext} from "@/common/contexts/Config";
import {NodeContext} from "@/common/contexts/Node";
import {isLocalNode} from "@/common/contexts/Node/nodeSelection";
import {TargetsContext} from "@/common/contexts/Targets";
import {useStorageSession} from "../useStorageSession";
import {chooseAndReadJson} from "@/common/utils/FileImport";
import {ToastNotificationContext} from "@/common/contexts/ToastNotification";
import {t} from "i18next";
import {FontAwesomeIcon} from "@fortawesome/react-fontawesome";
import ToggleSwitch from "@/common/components/ToggleSwitch";
import {faClockRotateLeft, faFileExport, faFileImport} from "@fortawesome/free-solid-svg-icons";

export default ({open, subscribeToClosing, isDisplayed, close}) => {
    const session = useStorageSession(open, subscribeToClosing);
    // A switch also clears the opt-in to include secrets in the export.
    return <ConfigurationTab key={`${session.scope}:${open}`} session={session}
                             isDisplayed={isDisplayed} close={close}/>;
};

const ConfigurationTab = ({session, isDisplayed, close}) => {
    const node = session.scope;
    const [, reloadConfig] = useContext(ConfigContext);
    const {reloadTargets} = useContext(TargetsContext);
    const updateNodes = useContext(NodeContext)?.[1];
    const [deleteWarning, setDeleteWarning] = useState(false);
    const updateToast = useContext(ToastNotificationContext);

    // Off by default, and stated rather than assumed: a plain export is safe to
    // attach to a bug report, while the one that restores an instance verbatim
    // carries node passwords, integration tokens and the admin password hash.
    const [includeSecrets, setIncludeSecrets] = useState(false);

    // The list of nodes belongs to the local instance whichever one is shown;
    // reloadTargets drops a node that is no longer displayed by itself.
    const refreshInPlace = () => {
        if (session.active || isDisplayed(node)) reloadConfig({node});
        reloadTargets({node});
        if (isLocalNode(node)) updateNodes();
    };

    // Rebuilding all providers at the same URL is only safe if that would
    // reopen this instance. Never overwrite another tab's selection to do it.
    const refreshAfterReplacement = () => {
        const stored = readStored("currentNode");
        if (isLocalNode(stored) ? isLocalNode(node) : stored === String(node))
            return window.location.reload();

        refreshInPlace();
    };

    // Every action below answers with a toast either way: the helpers hand
    // back the raw response, and a refused reset used to report "completed"
    // over a configuration the server had left untouched.
    const exportConfig = () => {
        if (!session.active) return;
        const path = `/storage/config${includeSecrets ? "?includeSecrets=true" : ""}`;
        downloadRequest(path, {}, {}, null, {node, signal: session.signal}).then(() => {
            if (!session.active) return;
            updateToast(t("storage.settings_exported"), "green", faFileExport);
            close();
        }).catch((error) => {
            if (session.active) updateToast(error.message || t("dropdown.changes_unsaved"), "red");
        });
    }

    const importConfig = async () => {
        if (!session.active) return;
        // The helper owns the picker and the parse: a truncated backup used to
        // throw uncaught inside reader.onload, and nothing on screen moved.
        let data;
        try {
            data = await chooseAndReadJson();
        } catch {
            if (session.active) updateToast(t("storage.import_config_error"), "red");
            return;
        }

        if (data === null || !session.active) return;

        const res = await request("/storage/config", "PUT", data, {}, {node}).catch(() => null);

        // A restore is abandoned whole on the first value it cannot read, and the
        // route names that value. Reading only res.ok left the operator holding a
        // file that would not go back and every stored key to bisect by hand -
        // which is exactly what the server had already worked out and sent.
        const body = res?.ok ? null : await res?.json().catch(() => null);
        const scheduleFailed = body?.committed === true && body.scheduleApplied === false;
        // Replaced on the server whether or not the dialog is still open. Once
        // it is closed the page is not reloaded: the reader has moved on.
        if (scheduleFailed || (res?.ok && !session.active)) refreshInPlace();
        if (!session.active) return;

        if (res?.ok) {
            updateToast(t("storage.settings_imported"), "green", faFileImport);
            close();
            refreshAfterReplacement();
            return;
        }

        if (scheduleFailed)
            return updateToast(t("storage.import_config_schedule_pending"), "orange");

        // Left open on a refusal, the way the tests tab beside it is: closing
        // dropped the operator back to the dashboard with a red toast and no
        // dialog to pick another file in.
        updateToast(body?.key
            ? t("storage.import_config_error_key", {key: body.key})
            : t("storage.import_config_error"), "red");
    }

    const factoryReset = () => {
        if (!session.active) return;
        if (!deleteWarning) {
            setDeleteWarning(true);
            return;
        }

        setDeleteWarning(false);
        request("/storage/config", "DELETE", {}, {}, {node}).then((res) => {
            if (res.ok && !session.active) refreshInPlace();
            if (!session.active) return;
            if (!res.ok) return updateToast(t("dropdown.changes_unsaved"), "red");

            updateToast(t("storage.factory_reset_completed"), "green", faClockRotateLeft);
            close();
            refreshAfterReplacement();
        }).catch(() => {
            if (session.active) updateToast(t("dropdown.changes_unsaved"), "red");
        });
    }

    return (
        <>
            <div className="storage-row">
                {/* Marked as hinted: the sentence below is part of this
                    label's content, so without a basis holding it back the
                    label asks for the width of the whole sentence and the row
                    wraps in every language. The rows that carry only a heading
                    ask for their own words and stay on one line where they
                    fit. */}
                <div className="storage-row-label storage-row-label-hinted">
                    <FontAwesomeIcon icon={faFileExport}/>
                    <h3>{t("storage.export_settings")}</h3>
                    {/* Both sentences at once, stacked in one cell with the
                        inactive one hidden in place: the paragraph stays as
                        tall as the longer sentence, so ticking the toggle
                        cannot grow the hint and push the toggle out from
                        under the pointer that just clicked it. The aria-hidden
                        that mutes the inactive sentence is also what the
                        stylesheet keys the hiding on. */}
                    <p className="storage-row-hint storage-row-hint-swap">
                        <span aria-hidden={includeSecrets}>{t("storage.export_redacted_desc")}</span>
                        <span aria-hidden={!includeSecrets}>{t("storage.export_with_secrets_desc")}</span>
                    </p>
                    {/* Under the words rather than beside the button: this
                        chooses what the export contains, so it belongs to the
                        row's description and not to its actions. Sitting in
                        the button cluster, it also took the button out of line
                        with Import and Reset on any language long enough to
                        wrap the row - and its own text ended up stranded in
                        the middle of it. */}
                    {/* A div, as every other row that holds a ToggleSwitch: the
                        switch draws a label element of its own, and a label wrapping
                        a label is not a thing HTML allows - two labels claimed
                        one click, and a reader announced the control twice. */}
                    <div className="storage-row-toggle">
                        <span>{t("storage.include_secrets")}</span>
                        <ToggleSwitch checked={includeSecrets} onChange={setIncludeSecrets}
                                      label={t("storage.include_secrets")}/>
                    </div>
                </div>
                <div className="storage-row-actions">
                    <button className="dialog-btn" onClick={exportConfig}>{t("storage.export")}</button>
                </div>
            </div>

            <div className="storage-row">
                <div className="storage-row-label">
                    <FontAwesomeIcon icon={faFileImport}/>
                    <h3>{t("storage.import_settings")}</h3>
                </div>
                <div className="storage-row-actions">
                    <button className="dialog-btn" onClick={importConfig}>{t("storage.import")}</button>
                </div>
            </div>

            <div className="storage-row">
                <div className="storage-row-label">
                    <FontAwesomeIcon icon={faClockRotateLeft}/>
                    <h3>{t("storage.factory_reset")}</h3>
                </div>
                <div className="storage-row-actions">
                    <button className="dialog-btn dialog-secondary" onClick={factoryReset}>
                        {deleteWarning ? t("storage.confirm_reset") : t("storage.reset")}</button>
                </div>
            </div>
        </>
    )
}
