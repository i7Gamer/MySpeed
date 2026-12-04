import { readSource } from "../helpers/source.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    focusEscaped, focusableWithin, initialFocusTarget, nextFocus
} from "../../client/src/common/hooks/useModalFocus.js";

const CLIENT_SRC = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "client", "src");

const read = (file) => readSource(path.join(CLIENT_SRC, file));

/**
 * Stand-ins for DOM nodes. querySelectorAll and the two attributes the filter
 * reads are the whole of the DOM this judgement touches, which is why it is
 * exported apart from the hook - the same split useClickOutside makes.
 */
const control = (attributes = {}) => ({
    ...attributes,
    getAttribute: (name) => attributes[name] ?? null,
    // Answered per selector, because focusEscaped asks the DOM two different
    // questions: whether this sits inside some overlay's backdrop, and whether
    // it sits inside a popover an overlay has rendered outside itself.
    closest: (selector) => selector === "[data-overlay-portal]"
        ? (attributes.inPortal ? {} : null)
        : (attributes.inOverlay ? {} : null)
});

const container = (...children) => ({querySelectorAll: () => children});

describe("focusableWithin", () => {
    it("lists the controls a Tab would visit", () => {
        const ok = control(), cancel = control();

        assert.deepEqual(focusableWithin(container(ok, cancel)), [ok, cancel]);
    });

    // A disabled button is skipped by the browser's own Tab, so a trap that
    // counted it would wrap onto an element focus never lands on.
    it("skips a disabled control", () => {
        const ok = control();

        assert.deepEqual(focusableWithin(container(control({disabled: true}), ok)), [ok]);
    });

    it("skips one hidden from assistive technology", () => {
        const ok = control();

        assert.deepEqual(focusableWithin(container(control({"aria-hidden": "true"}), ok)), [ok]);
    });

    it("answers empty for nothing mounted", () => {
        assert.deepEqual(focusableWithin(null), []);
        assert.deepEqual(focusableWithin(undefined), []);
    });
});

/**
 * Where Tab should land, decided apart from the DOM that will act on it.
 *
 * Returning null rather than an element is the case that matters most: a Tab in
 * the middle of the dialog is the browser's own to answer, and claiming it would
 * mean re-implementing tab order rather than closing it into a loop.
 */
describe("nextFocus", () => {
    const first = control(), middle = control(), last = control();
    const dialog = container(first, middle, last);

    it("wraps forward from the last control", () => {
        assert.equal(nextFocus(dialog, {shiftKey: false}, last), first);
    });

    it("wraps backward from the first", () => {
        assert.equal(nextFocus(dialog, {shiftKey: true}, first), last);
    });

    it("leaves a Tab in the middle to the browser", () => {
        assert.equal(nextFocus(dialog, {shiftKey: false}, first), null);
        assert.equal(nextFocus(dialog, {shiftKey: true}, last), null);
        assert.equal(nextFocus(dialog, {shiftKey: false}, middle), null);
    });

    /**
     * Focus that is not on any of them is focus that has left the dialog - or
     * has never been in it, which is the state the overlay opens in when the
     * control that opened it stays focused behind the backdrop.
     */
    it("pulls focus back in when it is outside", () => {
        assert.equal(nextFocus(dialog, {shiftKey: false}, control()), first);
        assert.equal(nextFocus(dialog, {shiftKey: true}, control()), last);
    });

    // A dialog with nothing focusable in it still must not hand the page
    // behind it back to Tab, so the dialog itself takes the key.
    it("falls back to the dialog when nothing in it is focusable", () => {
        const empty = container();

        assert.equal(nextFocus(empty, {shiftKey: false}, control()), empty);
    });
});

/**
 * Whether focus leaving the dialog is an escape, or something to allow.
 *
 * The Tab trap is a listener on the dialog, so it only ever hears keys pressed
 * inside it. That is enough while focus stays in - and focus can leave without
 * pressing anything: a mousedown on the backdrop blurs to the body, and so does
 * a control that unmounts itself, like the back arrow inside the storage
 * dialog. On a dialog whose backdrop click is a no-op - the welcome wizard,
 * which is also the only one with no Escape - that state was permanent: the trap
 * went inert, and Tab walked the page behind a backdrop advertising aria-modal.
 *
 * An overlay opened over this one is not an escape. Pulling focus back from a
 * stacked alert would fight the alert for it.
 */
describe("focusEscaped", () => {
    const inside = control();
    const dialog = {contains: (node) => node === inside};

    it("counts focus that went nowhere", () => {
        assert.equal(focusEscaped(dialog, null), true);
        assert.equal(focusEscaped(dialog, undefined), true);
    });

    it("counts focus that landed on the page behind", () => {
        assert.equal(focusEscaped(dialog, control()), true);
    });

    it("allows focus that stayed inside", () => {
        assert.equal(focusEscaped(dialog, inside), false);
    });

    it("allows an overlay opened over this one to take it", () => {
        assert.equal(focusEscaped(dialog, control({inOverlay: true})), false);
    });
});

/**
 * Where focus goes when an overlay opens.
 *
 * "The first focusable" is the wrong answer for an alert, and wrong in a way
 * that changes what a key does: its close X is the first thing in the header,
 * and the document-level Enter handler declines a key aimed at a button inside
 * the alert - so the browser turns Enter into a click on whatever holds focus.
 * Seated on the X, a confirmation answered Enter by cancelling.
 */
describe("initialFocusTarget", () => {
    const primary = control(), other = control();
    const dialog = {...container(other, primary), contains: (node) => [other, primary].includes(node)};

    it("prefers the control the overlay names", () => {
        assert.equal(initialFocusTarget(dialog, primary, control()), primary);
    });

    it("falls back to the first focusable when none is named", () => {
        assert.equal(initialFocusTarget(dialog, undefined, control()), other);
    });

    /**
     * But never the close control. The header comes first in both overlays, so
     * the first focusable in document order is the X - and opening on it is how
     * an alert came to answer Enter by cancelling a confirmation. On a Dialog it
     * is milder and still wrong: Enter closes a settings dialog the moment it
     * opens, and a reader has to Tab past the dismiss button to reach the first
     * field.
     */
    it("skips the close control when choosing for itself", () => {
        const dismiss = control({"data-overlay-dismiss": ""});
        const field = control();
        const withDismissFirst = {
            ...container(dismiss, field),
            contains: (node) => [dismiss, field].includes(node)
        };

        assert.equal(initialFocusTarget(withDismissFirst, undefined, control()), field);
    });

    // Unless it is the only thing there - an alert with no buttons but its X.
    it("takes the close control when it is the only one", () => {
        const dismiss = control({"data-overlay-dismiss": ""});
        const only = {...container(dismiss), contains: (node) => node === dismiss};

        assert.equal(initialFocusTarget(only, undefined, control()), dismiss);
    });

    // The input variant of an alert autoFocuses its field, and moving that to a
    // button would put the caret nowhere.
    it("leaves focus alone when it is already inside", () => {
        assert.equal(initialFocusTarget(dialog, primary, other), null);
    });

    it("falls back to the dialog when it holds nothing focusable", () => {
        const empty = {...container(), contains: () => false};

        assert.equal(initialFocusTarget(empty, undefined, control()), empty);
    });
});

/**
 * Both overlays, held to the same rules.
 *
 * Neither told assistive technology that a modal had opened, neither moved
 * focus into it, neither kept Tab inside it, and neither put focus back where it
 * came from on close. Opening a settings dialog from the header gear left focus
 * on the gear: nothing was announced, Tab walked the whole page underneath
 * before reaching the dialog, and closing it dropped focus to the top of the
 * document.
 *
 * A source scan for the markup, like the other rendering rules here - node
 * cannot parse JSX - and the judgement above is tested directly.
 */
describe("the overlays announce themselves and hold focus", () => {
    const OVERLAYS = [
        {what: "the dialog", file: "common/contexts/Dialog/DialogContext.jsx"},
        {what: "an alert", file: "common/contexts/Alert/AlertContext.jsx"}
    ];

    for (const {what, file} of OVERLAYS) {
        const source = read(file);

        it(`announces ${what} as a modal`, () => {
            assert.match(source, /role="dialog"/,
                `${what} is announced as a plain group of elements`);
            assert.match(source, /aria-modal="true"/,
                `${what} does not tell a screen reader the page behind it is inert`);
        });

        // Focus has to be able to land on the dialog itself: it is where focus
        // goes when nothing inside it is focusable.
        it(`lets focus rest on ${what} itself`, () => {
            assert.match(source, /tabIndex=\{-1}/,
                `${what} cannot receive focus, so there is nowhere to put it on open`);
        });

        it(`keeps focus inside ${what} and gives it back`, () => {
            assert.match(source, /useModalFocus\(/,
                `${what} manages no focus at all: none on open, none trapped, none restored`);
        });

        /**
         * Being open and holding focus are two different states, and only an
         * alert can be in one without the other. Keying the restore on the
         * second gave focus back to the page the moment another alert stacked
         * over this one - under two backdrops, scrolling the page to reach it -
         * and the alert above then recorded that as its own place to return to.
         */
        it(`tells ${what} apart from ${what} that also holds focus`, () => {
            assert.match(source, /useModalFocus\(dialogRef, \{/,
                `${what} still passes a bare flag, so open and focused are one state`);
        });

        /**
         * The close control was a bare FontAwesome svg carrying an onClick.
         * FontAwesome renders it aria-hidden, so it announced as nothing at
         * all, and an svg is not in the tab order - a reader was never told a
         * close control existed and had to know to press Escape.
         */
        it(`offers a real close control on ${what}`, () => {
            assert.match(source, /<button\s+type="button"[\s\S]{0,200}?aria-label=\{t\("dialog\.close"\)}/,
                `${what} closes from an unfocusable, unnamed glyph`);
        });

        // Marked, so the seating rule can skip it without knowing its class.
        it(`marks the close control on ${what} as the one not to open on`, () => {
            assert.match(source, /data-overlay-dismiss/,
                `${what} opens on its own close button, which Enter then presses`);
        });

        // Every one of them, not just the one this range added. A button left
        // untyped defaults to submit, and typing one of four is the state where
        // the next reader cannot tell which way the file means to go.
        it(`declares an explicit type on every button ${what} draws`, () => {
            const opened = (source.match(/<button\b/g) ?? []).length;
            const typed = (source.match(/<button\s+type="button"/g) ?? []).length;

            assert.notEqual(opened, 0, `${what} draws no buttons at all`);
            assert.equal(typed, opened, `a button in ${what} leaves its type to the browser`);
        });
    }

    // The alert has its title to hand, so it says what it is; the dialog's
    // title is written by whoever renders the header, so it is wired by id.
    it("names the alert with its own title", () => {
        assert.match(read("common/contexts/Alert/AlertContext.jsx"), /aria-label=\{alert\.title}/,
            "an alert is announced as an unnamed dialog");
    });

    it("names the dialog with the heading its header draws", () => {
        const source = read("common/contexts/Dialog/DialogContext.jsx");

        assert.match(source, /aria-labelledby=/, "the dialog is announced as an unnamed dialog");
        assert.match(source, /useId\(/, "the label is wired by a fixed id, which repeats when two dialogs mount");
    });

    /**
     * And the one dialog that draws no header names itself outright.
     *
     * An aria-labelledby pointing at an element nobody rendered resolves to
     * nothing, and role="dialog" does not fall back to the content - so the
     * first-run wizard, which is also the only modal that cannot be dismissed,
     * would announce as an unnamed dialog.
     */
    it("does not point the label at an id no header will carry", () => {
        const source = read("common/contexts/Dialog/DialogContext.jsx");

        assert.match(source, /aria-labelledby=\{label \? undefined : labelId}/,
            "a dialog with no DialogHeader still claims a label that nothing carries");
    });

    it("names the one dialog that draws a banner instead of a header", () => {
        const welcome = read("common/components/WelcomeDialog/WelcomeDialog.jsx");

        // The rendered element, not the word: the comment beside the fix names
        // DialogHeader to say what this dialog does instead of one.
        assert.equal(welcome.includes("<DialogHeader"), false,
            "the welcome dialog draws a header now, so this rule has the wrong subject");
        assert.match(welcome, /label=\{t\("welcome\.title"\)}/,
            "the welcome dialog is announced as an unnamed dialog it cannot be dismissed from");
    });

    /**
     * Ordinary alerts open on their primary button, not whatever comes first
     * in the markup. A hard-to-undo confirmation may instead name its footer
     * decline button, as verified by the rendered restore dialog tests.
     */
    it("opens an alert on a named footer action", () => {
        const source = read("common/contexts/Alert/AlertContext.jsx");

        assert.match(source, /initialFocus:\s*(?:cancelByDefault\s*\?\s*cancelRef\s*:\s*)?submitRef\b/,
            "the alert no longer names its initial action or makes ordinary alerts decline by default");
        // Order-independent: the type attribute is stated first on every button
        // in this file, so the ref is not the tag's opening token.
        assert.match(source, /<button[^>]*\bref=\{submitRef}/,
            "nothing marks the primary button for focus");
    });

    // And it gives focus back to the control it was opened from, recorded then
    // rather than read on mount - by then autoFocus has already moved it.
    it("remembers where an alert was opened from", () => {
        const source = read("common/contexts/Alert/AlertContext.jsx");

        assert.match(source, /openedFrom: document\.activeElement/,
            "the alert records no opener, so focus is restored to its own field");
        assert.match(source, /restoreTo:\s*alert\.openedFrom/,
            "the recorded opener is never handed to the hook");
    });
});

/**
 * A popover the overlay opened but rendered somewhere else.
 *
 * DropdownSelect portals its menu to the body, because the dialog it sits in
 * carries a backdrop-filter and that makes the dialog a containing block for
 * anything positioned fixed inside it. So the menu is a sibling of the
 * backdrop rather than a descendant of the dialog - and every question the trap
 * asks by containment answers "outside".
 *
 * Left alone rather than recovered from: the menu belongs to the dialog even
 * though it is not inside it, and pulling focus back out of it is the trap
 * fighting the control the reader just opened.
 */
describe("focusEscaped and a portalled popover", () => {
    const dialog = {contains: () => false};

    it("does not count focus that landed in one", () => {
        assert.equal(focusEscaped(dialog, control({inPortal: true})), false);
    });

    it("still counts focus that landed on the page behind", () => {
        assert.equal(focusEscaped(dialog, control()), true);
    });
});
