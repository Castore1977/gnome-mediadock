import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const ANIMATION_DURATION_MS = 200;
const PRESSURE_THRESHOLD = 40;
const PRESSURE_TIMEOUT_MS = 300;
const REVEAL_CHECK_MS = 300;
const CHECK_DEBOUNCE_MS = 60;

const IGNORED_WINDOW_TYPES = new Set([
    Meta.WindowType.DESKTOP,
    Meta.WindowType.DOCK,
    Meta.WindowType.SPLASHSCREEN,
]);

function rectsIntersect(a, b) {
    return (
        a.x < b.x + b.width &&
        a.x + a.width > b.x &&
        a.y < b.y + b.height &&
        a.y + a.height > b.y
    );
}

export class Intellihide {
    constructor(dock, mediaPopup) {
        this._dock = dock;
        this._mediaPopup = mediaPopup;
        this._windowTracker = Shell.WindowTracker.get_default();

        this._hidden = false;
        this._inOverview = Main.overview.visible;
        this._edgeRevealed = false;

        this._checkTimeoutId = 0;
        this._revealCheckId = 0;
        this._signalIds = [];
        this._trackedWindow = null;
        this._trackedWinSignals = [];
        this._pressureBarrier = null;
        this._barrier = null;

        this._connectSignals();
        this._setupBarrier();
        this.update();
    }

    _connectSignals() {
        const sub = (obj, sig, fn) => {
            const id = obj.connect(sig, fn);
            this._signalIds.push({obj, id});
        };

        sub(global.display, 'notify::focus-window', () => {
            this._trackFocusedWindow();
            this._scheduleCheck();
        });
        sub(global.display, 'restacked', () => this._scheduleCheck());
        sub(global.workspace_manager, 'active-workspace-changed', () => this._scheduleCheck());
        sub(Main.layoutManager, 'monitors-changed', () => {
            this._setupBarrier();
            this._scheduleCheck();
        });

        sub(Main.overview, 'showing', () => {
            this._inOverview = true;
            this._mediaPopup.hideImmediate();
            this._setHidden(true, true);
        });
        sub(Main.overview, 'hidden', () => {
            this._inOverview = false;
            this.update();
        });

        this._trackFocusedWindow();
    }

    _trackFocusedWindow() {
        this._untrackFocusedWindow();
        const win = global.display.focus_window;
        if (!win)
            return;
        this._trackedWindow = win;
        this._trackedWinSignals.push(
            win.connect('position-changed', () => this._scheduleCheck()),
            win.connect('size-changed', () => this._scheduleCheck()),
            win.connect('notify::minimized', () => this._scheduleCheck())
        );
    }

    _untrackFocusedWindow() {
        if (this._trackedWindow) {
            for (const id of this._trackedWinSignals)
                this._trackedWindow.disconnect(id);
            this._trackedWindow = null;
            this._trackedWinSignals = [];
        }
    }

    _setupBarrier() {
        this._destroyBarrier();
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        try {
            this._pressureBarrier = new Layout.PressureBarrier(
                PRESSURE_THRESHOLD,
                PRESSURE_TIMEOUT_MS,
                Shell.ActionMode.NORMAL
            );
            this._pressureBarrier.connect('trigger', () => {
                if (this._inOverview || monitor.inFullscreen)
                    return;
                this._onEdgeTriggered();
            });

            this._barrier = new Meta.Barrier({
                backend: global.backend,
                x1: monitor.x + 1,
                x2: monitor.x + monitor.width - 1,
                y1: monitor.y + monitor.height,
                y2: monitor.y + monitor.height,
                directions: Meta.BarrierDirection.NEGATIVE_Y,
            });
            this._pressureBarrier.addBarrier(this._barrier);
        } catch {
            this._destroyBarrier();
        }
    }

    _destroyBarrier() {
        if (this._barrier && this._pressureBarrier)
            this._pressureBarrier.removeBarrier(this._barrier);
        if (this._pressureBarrier) {
            this._pressureBarrier.destroy();
            this._pressureBarrier = null;
        }
        if (this._barrier) {
            this._barrier.destroy();
            this._barrier = null;
        }
    }

    _onEdgeTriggered() {
        this._edgeRevealed = true;
        this._setHidden(false, false);

        if (this._revealCheckId)
            GLib.Source.remove(this._revealCheckId);

        this._revealCheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REVEAL_CHECK_MS, () => {
            if (this._dock.isHovered || this._mediaPopup.isVisible || this._dock.isMenuOpen)
                return GLib.SOURCE_CONTINUE;

            const rect = this._dock.getRestingRect();
            const [px, py] = global.get_pointer();
            const nearDock = rect &&
                px >= rect.x - 16 &&
                px <= rect.x + rect.width + 16 &&
                py >= rect.y - 16;

            if (nearDock)
                return GLib.SOURCE_CONTINUE;

            this._revealCheckId = 0;
            this._edgeRevealed = false;
            this.update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleCheck() {
        if (this._checkTimeoutId)
            return;
        this._checkTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CHECK_DEBOUNCE_MS, () => {
            this._checkTimeoutId = 0;
            this.update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _focusedAppOverlapsDock() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return false;
        if (monitor.inFullscreen)
            return true;

        const dockRect = this._dock.getRestingRect();
        if (!dockRect)
            return false;

        const focusWin = global.display.focus_window;
        if (!focusWin || focusWin.minimized || IGNORED_WINDOW_TYPES.has(focusWin.window_type))
            return false;

        const activeWs = global.workspace_manager.get_active_workspace();
        const focusApp = this._windowTracker.get_window_app(focusWin);
        const windowsToCheck = focusApp ? focusApp.get_windows() : [focusWin];

        for (const win of windowsToCheck) {
            if (win.minimized || win.is_skip_taskbar() || IGNORED_WINDOW_TYPES.has(win.window_type))
                continue;
            if (win.get_monitor() !== monitor.index)
                continue;
            if (!win.is_on_all_workspaces() && win.get_workspace() !== activeWs)
                continue;

            const frame = win.get_frame_rect();
            if (rectsIntersect(frame, dockRect))
                return true;
        }
        return false;
    }

    update() {
        if (this._inOverview) {
            this._setHidden(true, true);
            return;
        }

        const lockedVisible =
            this._dock.isHovered ||
            this._mediaPopup.isVisible ||
            this._dock.isMenuOpen ||
            this._edgeRevealed;

        if (lockedVisible) {
            this._setHidden(false, false);
            return;
        }

        const shouldHide = this._focusedAppOverlapsDock();
        this._setHidden(shouldHide, false);
    }

    _setHidden(hide, immediate) {
        const actor = this._dock.actor;
        if (!actor)
            return;

        if (this._hidden === hide && !immediate) {
            if (hide) {
                const rect = this._dock.getRestingRect();
                actor.translation_y = rect ? rect.height + 16 : 96;
            }
            return;
        }
        this._hidden = hide;

        const rect = this._dock.getRestingRect();
        const targetY = hide ? (rect ? rect.height + 16 : 96) : 0;

        actor.remove_all_transitions();

        if (hide)
            this._mediaPopup.hideImmediate();

        if (immediate) {
            actor.translation_y = targetY;
            actor.visible = !hide;
            if (!hide)
                this._dock.reposition();
            return;
        }

        if (!hide) {
            actor.show();
            this._dock.reposition();
        }

        actor.ease({
            translation_y: targetY,
            duration: ANIMATION_DURATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (this._hidden)
                    actor.hide();
            },
        });
    }

    destroy() {
        if (this._checkTimeoutId) {
            GLib.Source.remove(this._checkTimeoutId);
            this._checkTimeoutId = 0;
        }
        if (this._revealCheckId) {
            GLib.Source.remove(this._revealCheckId);
            this._revealCheckId = 0;
        }
        this._untrackFocusedWindow();
        this._destroyBarrier();
        for (const {obj, id} of this._signalIds)
            obj.disconnect(id);
        this._signalIds = [];
    }
}
