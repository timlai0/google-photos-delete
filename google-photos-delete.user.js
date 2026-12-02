// ==UserScript==
// @name         Google Photos Delete with Down Arrow
// @namespace    http://tampermonkey.net/
// @version      1.18
// @description  Fast and reliable photo deletion in Google Photos using Down Arrow.
// @author       timlai0
// @match        https://photos.google.com/*
// @homepageURL  https://github.com/timlai0/google-photos-delete
// @supportURL   https://github.com/timlai0/google-photos-delete/issues
// @updateURL    https://raw.githubusercontent.com/timlai0/google-photos-delete/main/google-photos-delete.user.js
// @downloadURL  https://raw.githubusercontent.com/timlai0/google-photos-delete/main/google-photos-delete.user.js
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    // Guard against execution in background/helper iframes
    if (window.top !== window.self) return;

    const CONFIRM_PHRASES = [
        'in papierkorb verschieben',
        'in den papierkorb verschieben',
        'verschieben',
        'move to trash',
        'delete',
        'löschen',
        'trash'
    ];
    const TRASH_LABELS = [
        'in den papierkorb verschieben',
        'in papierkorb verschieben',
        'move to trash',
        'delete',
        'trash',
        'löschen'
    ];
    // Only real menu entries count: never tooltips / aria-hidden nodes, and no bare "Löschen"/"Delete"
    const MENU_TRASH = [
        'in papierkorb verschieben',
        'in den papierkorb verschieben',
        'move to trash'
    ];
    const THREE_DOTS = 'M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z';

    // Anything mentioning deleting the album itself must never be clicked or confirmed
    const ALBUM_DELETE_RE = /album\s+(löschen|delete)|(delete|lösch\w*)\s+(the\s+|das\s+)?album|alben?\s+lösch/i;

    // The "N ausgewählt" / "N selected" label shown while the grid is in multi-select mode
    const SELECTION_RE = /^\d+[\s\u00a0]+(ausgewählt|selected)$/i;

    const RETRY_MS = 450;      // wait this long for a click to take effect before clicking again
    const MAX_CLICKS = 4;      // per step
    const WATCHDOG_MS = 8000;  // hard limit for one whole delete, then everything is released

    const log = (...a) => console.log('Google Photos Delete:', ...a);
    const warn = (...a) => console.warn('Google Photos Delete:', ...a);

    // Helper to check if user is typing
    const isTyping = () => {
        const a = document.activeElement;
        return !!a && (['INPUT', 'TEXTAREA'].includes(a.tagName) || a.isContentEditable);
    };

    const normalizeText = (s) => (s || '').replace(/\u00a0/g, ' ').trim();

    // Menus/dialogs are position:fixed (offsetParent is null), so visibility is judged by size and computed style.
    // Do not reject opacity === '0' because html.gpd-busy intentionally forces opacity: 0 on menus/dialogs.
    const isVisible = (el) => {
        if (!el || !el.isConnected) return false;
        if (el.closest('[aria-hidden="true"]')) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const cs = window.getComputedStyle(el);
        return cs.visibility !== 'hidden' && cs.display !== 'none';
    };

    const visibleDialogs = () => Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter(isVisible);

    /**
     * Simulates a user click without passing `view: window` (which throws in sandboxed realms)
     * and without double-firing `.click()` after synthetic mouse events (which toggles menus closed).
     */
    function fastClick(el, forceSynthetic = false) {
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const baseOpts = {
            bubbles: true,
            cancelable: true,
            composed: true,
            button: 0,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2
        };

        const role = el.getAttribute('role');
        if (role === 'menuitem' || role === 'option' || forceSynthetic) {
            el.dispatchEvent(new PointerEvent('pointerdown', { ...baseOpts, buttons: 1 }));
            el.dispatchEvent(new MouseEvent('mousedown', { ...baseOpts, buttons: 1 }));
            el.dispatchEvent(new PointerEvent('pointerup', { ...baseOpts, buttons: 0 }));
            el.dispatchEvent(new MouseEvent('mouseup', { ...baseOpts, buttons: 0 }));
            el.dispatchEvent(new MouseEvent('click', { ...baseOpts, buttons: 0 }));
            return;
        }

        if (typeof el.click === 'function') {
            el.click();
        } else {
            el.dispatchEvent(new MouseEvent('click', { ...baseOpts, buttons: 0 }));
        }
    }

    /**
     * Navigates to the next photo when needed.
     */
    function goToNextPhoto(initialUrl) {
        if (!window.location.href.includes('/photo/')) return;
        // If Google Photos already advanced to the next photo automatically upon deletion, do not skip another photo
        if (initialUrl && window.location.href !== initialUrl) return;
        log('Navigating to next photo...');

        const scope = getActiveViewerRoot() || document;
        const nextBtn = Array.from(scope.querySelectorAll('button, div[role="button"]')).find(el => {
            if (!isVisible(el)) return false;
            const label = (el.getAttribute('aria-label') || '').toLowerCase();
            return label.includes('nächstes') || label.includes('next');
        });
        if (nextBtn) {
            fastClick(nextBtn);
            return;
        }

        ['keydown', 'keyup'].forEach(type => {
            document.dispatchEvent(new KeyboardEvent(type, {
                key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, which: 39, bubbles: true
            }));
        });
    }

    // ---- busy state -------------------------------------------------------------------------

    let busy = false;
    let watchdog = null;

    // While a delete runs, hide the popup menu/dialog and kill their animations so the
    // flash is invisible and the controls are ready at once. Always released via setBusy(false).
    const style = document.createElement('style');
    style.textContent = `
        html.gpd-busy [role="menu"], html.gpd-busy [role="dialog"], html.gpd-busy [role="alertdialog"] {
            opacity: 0 !important; transition: none !important; animation: none !important;
        }`;
    document.documentElement.appendChild(style);

    function setBusy(v) {
        busy = v;
        document.documentElement.classList.toggle('gpd-busy', v);
        clearTimeout(watchdog);
        if (v) {
            watchdog = setTimeout(() => {
                warn('timed out, releasing.');
                closeMenu();
                setBusy(false);
            }, WATCHDOG_MS);
        }
    }

    // Small popup confirming that a delete was triggered; one shared element so rapid deletes just restart it
    let toast = null;
    let toastTimer = null;
    function showToast(text) {
        if (!toast) {
            toast = document.createElement('div');
            toast.style.cssText = [
                'position:fixed', 'left:50%', 'bottom:48px', 'transform:translateX(-50%)',
                'z-index:2147483647', 'padding:10px 18px', 'border-radius:8px',
                'background:#202124', 'color:#fff', 'font:500 14px/1.2 "Google Sans",Roboto,Arial,sans-serif',
                'box-shadow:0 2px 8px rgba(0,0,0,.5)', 'pointer-events:none',
                'opacity:0', 'transition:opacity .12s'
            ].join(';');
            document.documentElement.appendChild(toast);
        }
        toast.textContent = text;
        toast.style.opacity = '1';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toast.style.opacity = '0'; }, 1200);
    }

    // Closes a popup menu we may have left open
    function closeMenu() {
        const openMenus = Array.from(document.querySelectorAll('[role="menu"]')).filter(isVisible);
        if (!openMenus.length) return;
        ['keydown', 'keyup'].forEach(type => {
            document.dispatchEvent(new KeyboardEvent(type, {
                key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true
            }));
        });
    }

    /**
     * Runs check() immediately, then on every DOM mutation (before the browser paints)
     * plus a short timer, until it returns true or timeoutMs passes.
     * onDone fires either way; onTimeout only on timeout.
     */
    function waitFor(check, timeoutMs, onDone, onTimeout) {
        const observer = new MutationObserver(() => tick());
        let timer = null;
        let finished = false;
        const finish = (ok) => {
            if (finished) return;
            finished = true;
            observer.disconnect();
            clearInterval(timer);
            clearTimeout(deadline);
            if (!ok && onTimeout) onTimeout();
            if (onDone) onDone();
        };
        const tick = () => {
            if (!finished && check()) finish(true);
        };
        const deadline = setTimeout(() => finish(false), timeoutMs);
        observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
        timer = setInterval(tick, 20);
        tick();
    }

    // ---- confirm dialog ---------------------------------------------------------------------

    function findConfirmButton(dialog) {
        const inDialog = dialog && Array.from(dialog.querySelectorAll('button, [role="button"]')).find(b => {
            if (!isVisible(b)) return false;
            const text = normalizeText(b.textContent).toLowerCase();
            const aria = normalizeText(b.getAttribute('aria-label')).toLowerCase();
            if (/^(abbrechen|cancel)$/i.test(text) || /^(abbrechen|cancel)$/i.test(aria)) return false;
            return CONFIRM_PHRASES.some(s => text === s || aria === s || text.includes(s));
        });
        if (inDialog) return inDialog;
        const jsBtn = document.querySelector('button[jsname="V67oAc"]');
        return jsBtn && isVisible(jsBtn) ? jsBtn : null;
    }

    function findOpenConfirmDialog(excludeSet) {
        return visibleDialogs().find(d => {
            if (excludeSet && excludeSet.has(d)) return false;
            if (ALBUM_DELETE_RE.test(d.textContent)) return false;
            return !!findConfirmButton(d);
        }) || null;
    }

    /**
     * Clicks the confirmation button (if the deletion needs one), checks the dialog really
     * closed and clicks again if not. Releases the busy lock when finished.
     */
    function monitorConfirm(baseline, initialUrl) {
        const start = performance.now();
        const inViewer = initialUrl.includes('/photo/');
        let clicks = 0;
        let lastClick = 0;
        let confirmDialog = null;

        waitFor(() => {
            const now = performance.now();

            const albumDialog = visibleDialogs().find(d => ALBUM_DELETE_RE.test(d.textContent));
            if (albumDialog) {
                warn('album deletion dialog detected, cancelling.');
                const cancel = Array.from(albumDialog.querySelectorAll('button, [role="button"]')).find(b =>
                    /^(abbrechen|cancel)$/i.test(normalizeText(b.textContent)));
                if (cancel) fastClick(cancel);
                return true;
            }

            if (clicks === 0) {
                const dialog = findOpenConfirmDialog(baseline) || visibleDialogs().filter(d => !baseline.has(d)).pop() || null;
                const btn = findConfirmButton(dialog);
                if (btn) {
                    confirmDialog = dialog;
                    log('clicking confirm button', btn);
                    fastClick(btn);
                    showToast('In Papierkorb verschoben');
                    clicks = 1;
                    lastClick = now;
                    return false;
                }
                // Conclude early only if deletion completed without a confirmation dialog
                const completedWithoutDialog = now - start > 350 && (
                    inViewer ? window.location.href !== initialUrl : !findSelectionLabel()
                );
                if (completedWithoutDialog || now - start > 2500) {
                    showToast('In Papierkorb verschoben');
                    return true;
                }
                return false;
            }

            if (!isVisible(confirmDialog)) {
                setTimeout(() => goToNextPhoto(initialUrl), 0);
                return true;
            }
            if (now - lastClick > RETRY_MS && clicks < MAX_CLICKS) {
                const btn = findConfirmButton(confirmDialog);
                if (btn) {
                    log('dialog still open, clicking confirm again');
                    fastClick(btn, clicks >= 1);
                    clicks++;
                    lastClick = now;
                }
            }
            return false;
        }, 4500, () => setBusy(false), () => warn('confirm dialog did not close.'));
    }

    // ---- main flow --------------------------------------------------------------------------

    function findTrashMenuItem() {
        // 1. Check menuitems directly by aria-label (e.g., aria-label="In Papierkorb verschieben")
        const directItem = Array.from(document.querySelectorAll('[role="menuitem"], [role="option"]')).find(el => {
            if (!isVisible(el) || el.closest('[role="tooltip"]')) return false;
            const label = normalizeText(el.getAttribute('aria-label'))
                .replace(/\s*[-–]\s*.*$/, '')
                .replace(/\s*\(.*\)$/, '')
                .toLowerCase();
            return MENU_TRASH.includes(label) && !/album/.test(label);
        });
        if (directItem) return directItem;

        // 2. Fallback: check leaf text nodes inside menus
        const leaf = Array.from(document.querySelectorAll('[role="menuitem"], [role="menu"] *')).find(el => {
            if (el.children.length) return false;
            const t = normalizeText(el.textContent).replace(/\s*\(.*\)$/, '').toLowerCase();
            if (!MENU_TRASH.includes(t)) return false;
            if (el.closest('[role="tooltip"], [aria-hidden="true"]')) return false;
            return isVisible(el);
        });
        return leaf ? (leaf.closest('[role="menuitem"], [role="option"], li, [role="button"], button') || leaf) : null;
    }

    /**
     * Clicks the options button, waits for the trash entry in the menu and clicks it,
     * re-trying each step if the click had no effect.
     */
    function deleteViaMenu(moreBtn, baseline, initialUrl) {
        log('opening options menu', moreBtn);
        const menuOpen = () => moreBtn.getAttribute('aria-expanded') === 'true' ||
            Array.from(document.querySelectorAll('[role="menu"]')).some(isVisible);

        let menuClicks = 0;
        let lastMenuClick = 0;
        let itemClicks = 0;
        let lastItemClick = 0;
        let menuItem = null;

        waitFor(() => {
            const now = performance.now();

            if (menuItem) {
                if (!isVisible(menuItem)) {
                    monitorConfirm(baseline, initialUrl);
                    return true;
                }
                if (visibleDialogs().some(d => !baseline.has(d))) {
                    monitorConfirm(baseline, initialUrl);
                    return true;
                }
                if (now - lastItemClick > RETRY_MS) {
                    if (itemClicks >= MAX_CLICKS) {
                        warn('trash entry did not respond.');
                        closeMenu();
                        setBusy(false);
                        return true;
                    }
                    const refreshed = findTrashMenuItem();
                    if (refreshed) menuItem = refreshed;
                    log('menu entry still there, clicking again');
                    fastClick(menuItem);
                    itemClicks++;
                    lastItemClick = now;
                }
                return false;
            }

            const foundItem = findTrashMenuItem();
            if (foundItem) {
                menuItem = foundItem;
                log('clicking menu item', menuItem);
                fastClick(menuItem);
                itemClicks = 1;
                lastItemClick = now;
                return false;
            }

            if (!menuOpen() && (menuClicks === 0 || now - lastMenuClick > RETRY_MS) && menuClicks < MAX_CLICKS) {
                fastClick(moreBtn);
                menuClicks++;
                lastMenuClick = now;
            }
            return false;
        }, 3500, null, () => {
            warn('trash menu item not found.');
            closeMenu();
            setBusy(false);
        });
    }

    /**
     * Finds the active photo viewer container when viewing a single photo (/photo/).
     * Prevents selecting the underlying album grid's toolbar buttons (z-index: 300)
     * when the photo viewer overlay (z-index: 450) is open on top of an album.
     */
    function getActiveViewerRoot() {
        const photoMatch = window.location.href.match(/\/photo\/([^/?#]+)/);
        const photoId = photoMatch ? photoMatch[1] : null;
        const candidates = Array.from(document.querySelectorAll('c-wiz')).filter(c => {
            if (!isVisible(c)) return false;
            if (photoId && (c.getAttribute('data-p') || '').includes(photoId)) return true;
            return window.getComputedStyle(c).zIndex === '450';
        });

        for (const c of candidates) {
            if (visibleButtons(c).length >= 2) return c;
        }
        return null;
    }

    /**
     * Main deletion logic.
     */
    function performDelete(selectionLabel) {
        const initialUrl = window.location.href;

        // 0. If a trash confirmation dialog is already open on screen, confirm it immediately
        const existingConfirm = findOpenConfirmDialog();
        if (existingConfirm) {
            monitorConfirm(new Set(), initialUrl);
            return;
        }

        const baseline = new Set(visibleDialogs());
        const inViewer = initialUrl.includes('/photo/');

        let root = document;
        if (selectionLabel) {
            root = selectionToolbar(selectionLabel);
        } else if (inViewer) {
            root = getActiveViewerRoot() || document;
        }

        if (!root) {
            warn('toolbar root not found, doing nothing.');
            setBusy(false);
            return;
        }

        // 1. Check for immediate Trash icon (labels may carry a shortcut hint like "Delete (#)")
        const directTrash = Array.from(root.querySelectorAll('button, [role="button"]')).find(b => {
            if (!isVisible(b)) return false;
            const label = normalizeText(b.getAttribute('aria-label') || b.getAttribute('data-tooltip'))
                .toLowerCase()
                .replace(/\s*\(.*\)\s*$/, '')
                .trim();
            return TRASH_LABELS.includes(label) && !/album/.test(label);
        });

        if (directTrash) {
            log('clicking trash button', directTrash);
            fastClick(directTrash);
            monitorConfirm(baseline, initialUrl);
            return;
        }

        // 2. Open "More options" Menu
        const toolbarBtns = visibleButtons(root);
        let moreBtn = rightmost(toolbarBtns.filter(isMoreButton));
        if (!moreBtn && root !== document) moreBtn = rightmost(toolbarBtns);

        if (moreBtn) {
            deleteViaMenu(moreBtn, baseline, initialUrl);
            return;
        }

        warn('no trash button or options menu found.', {
            toolbar: root,
            buttons: toolbarBtns.map(b => b.getAttribute('aria-label') || normalizeText(b.textContent) || b.outerHTML.slice(0, 80))
        });
        setBusy(false);
    }

    const findSelectionLabel = () => Array.from(document.querySelectorAll('div, span')).find(el =>
        el.children.length === 0 && isVisible(el) && SELECTION_RE.test(normalizeText(el.textContent)));

    const visibleButtons = (root) => Array.from(root.querySelectorAll('button, [role="button"]')).filter(isVisible);
    const rightmost = (els) => els.length
        ? els.reduce((a, b) => b.getBoundingClientRect().left > a.getBoundingClientRect().left ? b : a)
        : null;

    // The three-dots "more options" button, by icon path or label
    function isMoreButton(b) {
        if (b.querySelector('svg')?.innerHTML.includes(THREE_DOTS)) return true;
        const label = normalizeText(b.getAttribute('aria-label')).toLowerCase();
        return label.includes('optionen') || label.includes('options');
    }

    // The toolbar that holds that label: the nearest ancestor that also holds the options button
    // (the label and the buttons may sit in separate sub-containers); failing that, the nearest
    // ancestor with several buttons.
    function selectionToolbar(label) {
        let fallback = null;
        let el = label;
        for (let i = 0; el && i < 14; i++, el = el.parentElement) {
            const btns = visibleButtons(el);
            if (btns.some(isMoreButton)) return el;
            if (!fallback && btns.length >= 2) fallback = el;
        }
        return fallback;
    }

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowDown' || isTyping()) return;
        if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;

        if (busy) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }

        const inViewer = window.location.href.includes('/photo/');
        const label = inViewer ? null : findSelectionLabel();
        const hasOpenConfirm = !!findOpenConfirmDialog();
        if (!inViewer && !label && !hasOpenConfirm) return;

        e.preventDefault();
        e.stopPropagation();
        setBusy(true);
        performDelete(label);
    }, true);
})();
