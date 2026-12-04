import {Dialog, DialogHeader, DialogBody} from "@/common/contexts/Dialog";
import "./styles.sass";
import React, {useContext, useEffect, useLayoutEffect, useRef, useState} from "react";
import {t} from "i18next";
import i18n from "i18next";
import {faCheck, faCircleNodes, faExclamationTriangle, faFloppyDisk, faTrash, faTrashArrowUp} from "@fortawesome/free-solid-svg-icons";
import {FontAwesomeIcon} from "@fortawesome/react-fontawesome";
import {deleteRequest, jsonRequest, patchRequest, putRequest} from "@/common/utils/RequestUtil";
import {v4 as uuid} from 'uuid';
import {ConfigContext} from "@/common/contexts/Config";
import {generateRelativeTime} from "@/common/utils/FormatUtil";
import FormField from "@/common/components/FormField";
import ExpandableCard from "@/common/components/ExpandableCard";
import DropdownSelect from "@/common/components/DropdownSelect";
import {renderableIntegrations} from "@/common/components/IntegrationDialog/renderableIntegrations";
import {displayNameProblem, integrationFieldProblem, integrationPayload} from "@/common/components/IntegrationDialog/integrationPayload";
import {appendVariable, variableToken} from "@/common/components/IntegrationDialog/templateVariables";
import {integrationPlaceholder, integrationTitle} from "@/common/utils/InvariantText";
import {languages} from "@/i18n";
import {NodeContext} from "@/common/contexts/Node";
import {useDialogSession} from "@/common/hooks/useDialogSession";

// How long a saved card wears its checkmark, and how long a delete button
// stays armed waiting for the second press that means it.
export const SAVE_CONFIRM_MS = 1500;
export const DELETE_CONFIRM_MS = 3000;

const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const PREVIEW_READ_ONLY = "PREVIEW_READ_ONLY";

const fieldErrorMessage = (problem) => {
    switch (problem?.kind) {
        case "required": return t("integrations.errors.field_required");
        case "length": return t("integrations.errors.field_length", {max: problem.limit});
        case "format": return t("integrations.errors.field_format");
        case "choice": return t("integrations.errors.field_choice");
        case "number": return t("integrations.errors.field_number");
        case "integer": return t("integrations.errors.field_integer");
        case "minimum": return `${t("statistics.values.min")}: ${problem.limit}`;
        case "maximum": return `${t("statistics.values.max")}: ${problem.limit}`;
        default: return undefined;
    }
};

// Keep arbitrary response text (and potentially submitted secrets) out of the UI.
const mutationError = async (response) => {
    const error = new Error();
    if (response?.status === HTTP_BAD_REQUEST) error.reason = "integrations.errors.invalid";
    if (response?.status === HTTP_UNAUTHORIZED) error.reason = "integrations.errors.unauthorized";
    if (response?.status === HTTP_FORBIDDEN) {
        let body;
        try { body = await response.json(); } catch { /* Older nodes/proxies may answer without JSON. */ }
        error.reason = body?.type === PREVIEW_READ_ONLY
            ? "integrations.errors.preview" : "integrations.errors.forbidden";
    }
    return error;
};

const IntegrationCard = ({integration, integrationDef, onRemove, onUpdate, config, session}) => {
    const [displayName, setDisplayName] = useState(integration.displayName || integrationTitle(integration.name, t));
    const [fields, setFields] = useState(() => {
        const initial = {};
        integrationDef.fields.forEach(field => {
            const stored = integration.data?.[field.name];
            if (stored !== undefined && stored !== null) {
                initial[field.name] = stored;
            } else if (field.type === "boolean") {
                initial[field.name] = false;
            } else if (field.type === "number") {
                initial[field.name] = "";
            } else {
                initial[field.name] = "";
            }
        });
        return initial;
    });
    const [unsavedChanges, setUnsavedChanges] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saveConfirmed, setSaveConfirmed] = useState(false);
    const [deleteConfirmed, setDeleteConfirmed] = useState(false);
    const [error, setError] = useState(null);
    const [expanded, setExpanded] = useState(Boolean(integration.isNew));
    const [lastActivity, setLastActivity] = useState(generateRelativeTime(integration.lastActivity));

    /*
     * The two confirmation windows, held rather than merely started.
     *
     * Both were bare setTimeout calls with nothing keeping the id, which costs
     * twice. A card that leaves the screen inside either window - the dialog
     * closed on a checkmark, an unsaved integration removed by the second press
     * of its own delete button - left a callback in flight to set state on a
     * card that no longer exists. And a second arming inside an open window
     * left the first timer running, so the confirmation it started was cut
     * short by the one before it rather than running its own length.
     */
    const saveTimer = useRef(null);
    const deleteTimer = useRef(null);
    const draftRevision = useRef(0);
    const feedbackRevision = useRef(0);
    const bodyRef = useRef(null);
    const focusAfterExpand = useRef(false);
    const mounted = useRef(true);
    const current = () => mounted.current && session.active;

    const focusFirstError = () => bodyRef.current?.querySelector('[aria-invalid="true"]')?.focus();
    useLayoutEffect(() => {
        if (expanded && focusAfterExpand.current) {
            focusAfterExpand.current = false;
            focusFirstError();
        }
    }, [expanded]);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            clearTimeout(saveTimer.current);
            clearTimeout(deleteTimer.current);
        };
    }, []);

    useEffect(() => {
        const interval = setInterval(() => {
            if (integration.lastActivity) setLastActivity(generateRelativeTime(integration.lastActivity));
        }, 1000);
        return () => clearInterval(interval);
    }, [integration.lastActivity]);

    const updateField = (name, value) => {
        setFields(prev => ({...prev, [name]: value}));
        draftRevision.current++;
        setUnsavedChanges(true);
        setSaveConfirmed(false);
    };

    const nameProblem = displayNameProblem(displayName);
    const fieldProblems = new Map(integrationDef.fields.map(field => {
        const problem = integrationFieldProblem(field, fields[field.name]);
        // A blank secret on an explicitly redacted row was withheld, not left incomplete by the editor.
        const withheld = integration.secretsRedacted === true && field.secret === true && problem?.kind === "required";
        return [field.name, withheld ? null : problem];
    }));

    /**
     * The entries of a select: the server's options - for the language
     * field, the locale codes it can answer - labelled with the native names
     * the language menu already shows beside each flag, so neither side
     * lists the languages by hand. A code the menu does not know is shown as
     * itself rather than dropped, since the server would still accept it.
     */
    const selectOptions = (field) => (field.options ?? []).map((value) => ({
        value, label: languages.find((language) => language.code === value)?.name ?? value
    }));

    /**
     * The label for a field, falling back to the shared namespace.
     *
     * Most fields are an integration's own and are named under it. The
     * threshold settings are declared once and handed to every notifier, so
     * naming them per integration would mean the same six sentences written out
     * six times in each locale - and the lookup here is built from a template
     * literal, which the i18n key scanner cannot see, so every one of those
     * copies would be a string that ships as a raw key the moment it is
     * forgotten.
     */
    const fieldKeys = (fieldName, suffix = "") => [
        `integrations.${integration.name}.fields.${fieldName}${suffix}`,
        `integrations.fields.${fieldName}${suffix}`
    ];

    const getLabel = (fieldName) => {
        const key = fieldKeys(fieldName).find((candidate) => i18n.exists(candidate));
        return key ? t(key) : fieldName;
    };

    /**
     * The invariant placeholders first - the URLs and the numbers, which read
     * the same in every language and are therefore not in the locales at all.
     * See InvariantText.js for why they were taken out of them.
     */
    const getPlaceholder = (fieldName) => {
        const invariant = integrationPlaceholder(integration.name, fieldName);
        if (invariant !== undefined) return invariant;

        const key = fieldKeys(fieldName, "_placeholder").find((candidate) => i18n.exists(candidate));
        return key ? t(key) : getLabel(fieldName);
    };

    const handleSave = async () => {
        // A second click before the first save answers used to take the create
        // branch again - the id that sends a save down the PATCH path only
        // arrives with the first response - and the server filed two
        // integrations for one card. Same lock as every other dialog: a no-op
        // while a run is live, cleared in the finally so a refused save does
        // not wedge the card shut.
        if (saving) return;
        if (nameProblem || [...fieldProblems.values()].some(Boolean)) {
            if (expanded) focusFirstError();
            else {
                focusAfterExpand.current = true;
                setExpanded(true);
            }
            return;
        }
        setSaving(true);
        const submittedRevision = draftRevision.current;
        const submittedFeedback = ++feedbackRevision.current;

        const data = integrationPayload(integrationDef, fields, displayName);
        try {
            if (!integration.id) {
                const response = await putRequest(`/integrations/${integration.name}`, data);
                if (!response.ok) throw await mutationError(response);
                const result = await response.json();
                if (!current()) return;
                onUpdate(integration.uuid, {id: result.id, isNew: false});
            } else {
                const response = await patchRequest(`/integrations/${integration.id}`, data);
                if (!response.ok) throw await mutationError(response);
            }
            if (!current()) return;
            const unchanged = draftRevision.current === submittedRevision;
            setUnsavedChanges(!unchanged);
            setSaveConfirmed(unchanged);
            if (feedbackRevision.current === submittedFeedback) setError(null);
            clearTimeout(saveTimer.current);
            if (unchanged) saveTimer.current = setTimeout(() => setSaveConfirmed(false), SAVE_CONFIRM_MS);
        } catch (failure) {
            if (current() && feedbackRevision.current === submittedFeedback
                && draftRevision.current === submittedRevision)
                setError({operation: "save", reason: failure?.reason});
        } finally {
            if (current()) setSaving(false);
        }
    };

    const handleDelete = async () => {
        if (!deleteConfirmed) {
            setDeleteConfirmed(true);
            clearTimeout(deleteTimer.current);
            deleteTimer.current = setTimeout(() => setDeleteConfirmed(false), DELETE_CONFIRM_MS);
            return;
        }
        if (!integration.id) {
            onRemove(integration.uuid);
            return;
        }
        // Checked before the card disappears: a refused delete used to vanish
        // from the dialog and be back on the next open, with nothing said.
        const submittedFeedback = ++feedbackRevision.current;
        const response = await deleteRequest(`/integrations/${integration.id}`).catch(() => null);
        if (!current()) return;
        if (!response?.ok) {
            const failure = await mutationError(response);
            if (current() && feedbackRevision.current === submittedFeedback)
                setError({operation: "delete", reason: failure.reason});
            return;
        }
        onRemove(integration.uuid);
    };

    const getStatusClass = () => {
        if (integration.activityFailed) return "status-error";
        if (!integration.lastActivity) return "status-inactive";
        return "status-active";
    };

    const getStatusText = () => {
        if (integration.activityFailed) return t("failed");
        if (!integration.lastActivity) return t("integrations.activity.never_executed");
        return t("integrations.activity.last_run") + lastActivity;
    };

    return (
        <ExpandableCard icon={integrationDef.icon} title={displayName} subtitle={getStatusText()} statusDot={getStatusClass()}
            actions={<>
                {/* A bare FontAwesome glyph renders aria-hidden, so without a
                    label of its own a screen reader announced this as an
                    unnamed button. */}
                {!config.previewMode && unsavedChanges && !saveConfirmed && (
                    <button type="button" className="card-action-btn save-btn" disabled={saving}
                            aria-label={t("dialog.save")}
                            onClick={(e) => {e.stopPropagation(); handleSave();}}>
                        <FontAwesomeIcon icon={faFloppyDisk}/>
                    </button>
                )}
                {saveConfirmed && <span className="card-action-btn success-indicator"><FontAwesomeIcon icon={faCheck}/></span>}
                {/* Named for the state it is in, not only for what it does:
                    the second press is what actually deletes, and a reader who
                    only hears "Delete" both times never hears that the first
                    press changed anything. */}
                {!config.previewMode && (
                    <button type="button" className={`card-action-btn delete-btn ${deleteConfirmed ? "confirm" : ""}`}
                            aria-label={t(deleteConfirmed ? "storage.confirm_delete" : "storage.delete")}
                            onClick={(e) => {e.stopPropagation(); handleDelete();}}>
                        <FontAwesomeIcon icon={deleteConfirmed ? faTrashArrowUp : faTrash}/>
                    </button>
                )}
            </>}
            expanded={expanded} onExpandedChange={setExpanded} bodyRef={bodyRef}
            error={Boolean(error)} success={saveConfirmed}
            feedback={error && <p role="alert" className="integration-mutation-error">
                {t(error.operation === "delete" ? "integrations.errors.delete" : "integrations.errors.save")}
                {error.reason && <> {t(error.reason)}</>}
            </p>}>
            {/* Marked like every declared field. Without this the one value on
                the form that no module declares was also the one nothing could
                point at: the card resends it on every save, so an over-long
                name stored before the server capped it failed each one with a
                generic error over a field the operator never touched. */}
            <FormField label={t("integrations.display_name")} type="text" value={displayName}
                error={Boolean(nameProblem)} errorMessage={fieldErrorMessage(nameProblem)}
                onChange={(v) => { setDisplayName(v); draftRevision.current++; setUnsavedChanges(true); setSaveConfirmed(false); }} placeholder={t("integrations.display_name")}/>
            {integrationDef.fields.map((field) => (
                <div key={field.name} className="integration-field">
                    <FormField label={getLabel(field.name)}
                        type={field.type} value={fields[field.name]} onChange={(value) => updateField(field.name, value)}
                        placeholder={getPlaceholder(field.name)} error={Boolean(fieldProblems.get(field.name))}
                        errorMessage={fieldErrorMessage(fieldProblems.get(field.name))}
                        min={field.min} max={field.max} decimals={field.decimals}
                        options={field.type === "select" ? selectOptions(field) : undefined}/>
                    {/* Only a template carries a list, and the list is the
                        server's - it is the side that substitutes them. */}
                    {field.variables?.length > 0 && (
                        <div className="template-variables">
                            <span className="template-variables-label">{t("integrations.variables")}</span>
                            <div className="template-variables-list">
                                {field.variables.map((name) => (
                                    <button key={name} type="button" className="template-variable"
                                            title={t("integrations.variables_hint")}
                                            onClick={() => updateField(field.name,
                                                appendVariable(fields[field.name], name))}>
                                        {variableToken(name)}
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                </div>
            ))}
        </ExpandableCard>
    );
};

export const IntegrationDialog = ({open, onClose}) => {
    const [config] = useContext(ConfigContext);
    const currentNode = useContext(NodeContext)?.[2];
    const session = useDialogSession(open, currentNode);
    const [integrations, setIntegrations] = useState(null);
    const [active, setActive] = useState(null);
    // Kept, not only logged: the two lists were set on success alone and
    // `loading` read from their absence, so a 500 or a timeout left the
    // ellipsis animating for as long as the dialog stayed open, with the
    // reason in the console and the retry - closing and reopening - unsaid.
    const [loadError, setLoadError] = useState(null);
    const [attempt, setAttempt] = useState(0);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        if (!open) return;
        const generation = ++session.generation;
        const current = () => session.active && generation === session.generation;
        setLoading(true);
        setLoadError(null);
        Promise.all([jsonRequest("/integrations"), jsonRequest("/integrations/active")]).then(([intData, activeData]) => {
            if (!current()) return;
            setIntegrations(intData);
            setActive(activeData.map(item => ({...item, uuid: uuid()})));
        }).catch((error) => {
            if (!current()) return;
            console.error("Failed to load the integrations:", error);
            setLoadError(error);
        }).finally(() => {
            if (current()) setLoading(false);
        });
    }, [open, session, attempt]);

    // The rows this dialog can actually draw. A stored row whose integration
    // has since been removed has no definition, and IntegrationCard reads
    // `integrationDef.fields` in a state initialiser - so one of those did not
    // render a broken card, it threw during render and took the whole dialog
    // with it. Counted from here too, so a list of nothing but stale rows shows
    // the empty state rather than an empty list.
    const renderable = renderableIntegrations(active, integrations);

    // The wrapper the create menu is drawn in, whichever of the two branches
    // below drew it, and whether the create menu is owed its focus back.
    const wrapperRef = useRef(null);
    const owedFocus = useRef(false);

    // Functional updaters throughout: each of these runs after an await - the
    // add alongside a save already in flight, the remove after deleteRequest,
    // the update after putRequest resolves - so the `active` captured at render
    // is a snapshot a second overlapping edit has already moved past. Reading it
    // instead of the live list wrote one edit's stale copy back over another:
    // deleting A then B before A returned brought A back, and adding a card
    // while a save was in flight vanished when that save's updater landed. The
    // `renderable.length` read stays render-time on purpose - see the effect.
    const addIntegration = (item) => {
        owedFocus.current = renderable.length === 0;
        setActive(prev => [...prev, {uuid: uuid(), name: item.key, data: {}, isNew: true}]);
    };

    const removeIntegration = (id) => setActive(prev => prev.filter(item => item.uuid !== id));
    const updateIntegration = (id, updates) => setActive(prev => prev.map(item => item.uuid === id ? {...item, ...updates} : item));

    /*
     * Focus back on the create menu, when the choice replaced the one it was
     * made in.
     *
     * DropdownSelect hands focus to its own trigger when an item is chosen,
     * which is enough every time but the first. Adding the first integration
     * takes this dialog out of its empty state, and the two branches below hold
     * two different DropdownSelects - so the button just focused is removed in
     * the same commit that draws its replacement.
     *
     * Nothing else catches that. Chrome fires no event at all when a focused
     * element is removed: focus becomes <body> in silence, so the modal trap's
     * recovery, which is a focusout listener, never hears it. The one person
     * this menu exists for - somebody adding their first integration without a
     * mouse - was left behind the backdrop with the next Tab at the top of the
     * document.
     *
     * The same control in its new place, so the first add ends where every
     * later one does.
     *
     * A layout effect, so it runs before the microtask the trap's own watcher
     * is delivered on: the watcher would otherwise see focus on the body first
     * and seat it on the new card, and a reader would hear that control named
     * before this one. Both end here; only one of them is announced.
     */
    useLayoutEffect(() => {
        if (!owedFocus.current) return;

        owedFocus.current = false;
        wrapperRef.current?.querySelector(".dropdown-select-btn")?.focus();
    }, [renderable.length]);

    const dropdownItems = integrations ? Object.entries(integrations).map(([name, def]) => ({
        key: name, label: integrationTitle(name, t), icon: def.icon
    })) : [];

    return (
        <Dialog open={open} onClose={onClose} className="integration-dialog">
            {({close}) => (
                <>
                    <DialogHeader onClose={close}>{t("dropdown.integrations")}</DialogHeader>
                    <DialogBody>
                        {loadError ? (
                            <div className="integrations-load-error">
                                <p className="icon-red">{loadError.message}</p>
                                <button type="button" className="dialog-btn"
                                        onClick={() => setAttempt((count) => count + 1)}>
                                    {t("dialog.retry")}
                                </button>
                            </div>
                        ) : loading ? (
                            <div className="lds-ellipsis"><div/><div/><div/><div/></div>
                        ) : (
                            <div className="integrations-wrapper" ref={wrapperRef}>
                                {config.previewMode && renderable.length > 0 && (
                                    <div className="preview-warning">
                                        <FontAwesomeIcon icon={faExclamationTriangle}/>
                                        <span>{t("integrations.preview_active")}</span>
                                    </div>
                                )}
                                {renderable.length === 0 ? (
                                    <div className="empty-state">
                                        <FontAwesomeIcon icon={faCircleNodes}/>
                                        {/* Written plainly and rendered as
                                            written. It said "This integration
                                            is not active. Create" - singular,
                                            on a panel that is drawn only when
                                            there are none at all, and with a
                                            bare noun after it that repeated the
                                            button below. That noun was a bold
                                            call to action in the string, which
                                            this line used to strip along with
                                            the line break in front of it. */}
                                        <p>{t("integrations.none_added")}</p>
                                        <DropdownSelect items={dropdownItems} onSelect={addIntegration} buttonText={t("integrations.create")} disabled={config.previewMode}/>
                                    </div>
                                ) : (
                                    <>
                                        <div className="integrations-list">
                                            {renderable.map(item => (
                                                <IntegrationCard key={item.uuid} integration={item} integrationDef={integrations[item.name]}
                                                    onRemove={removeIntegration} onUpdate={updateIntegration} config={config} session={session}/>
                                            ))}
                                        </div>
                                        <DropdownSelect items={dropdownItems} onSelect={addIntegration} buttonText={t("integrations.create")} disabled={config.previewMode}/>
                                    </>
                                )}
                            </div>
                        )}
                    </DialogBody>
                </>
            )}
        </Dialog>
    );
};
