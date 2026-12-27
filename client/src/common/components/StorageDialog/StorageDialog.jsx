import "./styles.sass";
import React, {useCallback, useEffect, useId, useLayoutEffect, useRef, useState} from "react";
import {Dialog, DialogHeader, DialogBody} from "@/common/contexts/Dialog";
import {t} from "i18next";
import {FontAwesomeIcon} from "@fortawesome/react-fontawesome";
import {faDatabase, faGauge, faScrewdriverWrench} from "@fortawesome/free-solid-svg-icons";
import Speedtests from "./tabs/Speedtests";
import Configuration from "./tabs/Configuration";
import {jsonRequest} from "@/common/utils/RequestUtil";
import {useStorageSession} from "./useStorageSession";
import {formatBytes} from "@/common/utils/FormatUtil";

// Nulls, not zeros: a refused /storage is not an empty database, and
// formatBytes prints null as N/A where a 0 read as a fact.
const EMPTY_STORAGE = {size: null, testCount: null};

// The two halves of the dialog, in the order the arrows walk them.
const TABS = [
    {id: 1, icon: faGauge, labelKey: "storage.speedtests"},
    {id: 2, icon: faScrewdriverWrench, labelKey: "storage.configuration"}
];

// Both axes, because the tablist is a column on a desktop and a row on a
// narrow viewport - the arrows should work however it happens to be laid out.
const TAB_STEPS = {ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1};

export const StorageDialog = ({open, onClose}) => {
    const closingListeners = useRef(new Set());
    const subscribeToClosing = useCallback(listener => {
        closingListeners.current.add(listener);
        return () => closingListeners.current.delete(listener);
    }, []);
    const notifyClosing = useCallback(() => {
        closingListeners.current.forEach(listener => listener());
    }, []);
    const session = useStorageSession(open, subscribeToClosing);
    // Asked by writes that outlive their tab. The tabs unmount with the dialog,
    // so only this component can still say which instance is on screen.
    const displayedNode = useRef(session.scope);
    useLayoutEffect(() => { displayedNode.current = session.scope; }, [session.scope]);
    const isDisplayed = useCallback(node => displayedNode.current === node, []);
    const [result, setResult] = useState(null);
    const storageSize = result?.session === session ? result.storage : EMPTY_STORAGE;
    const [currentTab, setCurrentTab] = useState(TABS[0].id);
    const tablistId = useId();

    // A response from a previous opening is stale even after switching back
    // to the same node. Until this request answers, both figures are unknown.
    useEffect(() => {
        if (!session.active) return;
        const {scope: node, signal} = session;
        jsonRequest("/storage", {}, {node, signal}).catch(() => EMPTY_STORAGE).then(storage => {
            if (!signal.aborted) setResult({session, storage});
        });
    }, [session]);

    const tabId = (id) => `${tablistId}-tab-${id}`;

    /**
     * Selection follows focus, the way the ARIA tabs pattern reads: an arrow
     * lands on the other tab and shows its panel in the same stroke. Focus is
     * moved by hand because the roving tabindex below takes the unselected tab
     * out of the browser's own order - which is the point: Tab crosses the
     * tablist in one step, the arrows walk within it.
     */
    const moveTab = (event) => {
        const step = TAB_STEPS[event.key];
        const jump = event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : null;
        if (step === undefined && jump === null) return;

        event.preventDefault();
        const at = TABS.findIndex((tab) => tab.id === currentTab);
        const next = step === undefined ? jump : (at + step + TABS.length) % TABS.length;

        setCurrentTab(TABS[next].id);
        event.currentTarget.querySelectorAll('[role="tab"]')[next]?.focus();
    };

    return (
        <Dialog open={open} onClose={onClose} onCloseStart={notifyClosing} className="storage-dialog-wrapper">
            {({close}) => (
                <>
                    <DialogHeader onClose={close}>{t("dropdown.storage")}</DialogHeader>
                    <DialogBody>
                        <div className="storage-dialog">
                            <div className="storage-options">
                                {/* Buttons in a tablist, not divs with an
                                    onClick: Tab walked straight past the divs
                                    and Enter did nothing there, so the
                                    configuration half of this dialog - factory
                                    reset included - did not exist for a
                                    keyboard. Spans inside, because a paragraph
                                    may not sit in a button - the pagination
                                    documents the same trap. */}
                                <div className="storage-top" role="tablist" onKeyDown={moveTab}>
                                    {TABS.map((tab) => (
                                        <button type="button" key={tab.id} role="tab" id={tabId(tab.id)}
                                                className={"storage-tab" + (tab.id === currentTab ? " storage-item-active" : "")}
                                                aria-selected={tab.id === currentTab}
                                                aria-controls={`${tablistId}-panel`}
                                                tabIndex={tab.id === currentTab ? 0 : -1}
                                                onClick={() => setCurrentTab(tab.id)}>
                                            <FontAwesomeIcon icon={tab.icon}/>
                                            <span>{t(tab.labelKey)}</span>
                                        </button>
                                    ))}
                                </div>
                                <div className="storage-bottom">
                                    <div className="storage-tab reset-cursor">
                                        <FontAwesomeIcon icon={faDatabase}/>
                                        {/* A span like the tab labels above: the stylesheet
                                            styles one label element for the whole dialog, and
                                            a paragraph here silently fell out of that rule
                                            when the labels moved. Through formatBytes like every
                                            other byte count: the route answers in bytes, and a
                                            hand division by 1024 labelled KB never climbed a
                                            ladder, so a year of tests read as six digits of a
                                            unit nobody involved used. */}
                                        <span>{formatBytes(storageSize?.size)}</span>
                                    </div>
                                </div>
                            </div>
                            <div className="storage-manager" role="tabpanel"
                                 id={`${tablistId}-panel`} aria-labelledby={tabId(currentTab)}>
                                {currentTab === TABS[0].id && <Speedtests open={open} subscribeToClosing={subscribeToClosing} isDisplayed={isDisplayed} tests={storageSize?.testCount} close={close}/>}
                                {currentTab === TABS[1].id && <Configuration open={open} subscribeToClosing={subscribeToClosing} isDisplayed={isDisplayed} close={close}/>}
                            </div>
                        </div>
                    </DialogBody>
                </>
            )}
        </Dialog>
    );
}