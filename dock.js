import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const REBUILD_DEBOUNCE_MS = 50;

export class Dock {
    constructor(settings, mprisManager, mediaPopup, callbacks) {
        this._settings = settings;
        this._mpris = mprisManager;
        this._mediaPopup = mediaPopup;
        this._callbacks = callbacks;

        this._appFavorites = AppFavorites.getAppFavorites();
        this._appSystem = Shell.AppSystem.get_default();
        this._windowTracker = Shell.WindowTracker.get_default();

        this._hovered = false;
        this._menuOpen = false;
        this._activeMenu = null;
        this._activeMenuManager = null;
        this._rebuildTimeoutId = 0;
        this._signalIds = [];
        this._appButtons = new Map(); // appId -> { btn, app, runningDot, mediaDot }
        this._lastValidRect = null;

        this._buildUi();
        this._connectSignals();
        this.rebuild();
    }

    get actor() {
        return this._container;
    }

    get isHovered() {
        return this._hovered;
    }

    get isMenuOpen() {
        return this._menuOpen;
    }

    getRestingRect() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this._container)
            return this._lastValidRect;

        let width = 0;
        let height = 0;

        if (this._container.visible) {
            const [, natW] = this._container.get_preferred_width(-1);
            const [, natH] = this._container.get_preferred_height(natW);
            width = natW > 0 ? natW : this._container.width;
            height = natH > 0 ? natH : this._container.height;
        } else if (this._lastValidRect) {
            width = this._lastValidRect.width;
            height = this._lastValidRect.height;
        } else {
            const [, natW] = this._container.get_preferred_width(-1);
            const [, natH] = this._container.get_preferred_height(natW);
            width = natW;
            height = natH;
        }

        if (width <= 0 || height <= 0)
            return this._lastValidRect;

        const clampedW = Math.min(Math.round(width), monitor.width - 16);
        const clampedH = Math.round(height);
        const x = Math.round(monitor.x + (monitor.width - clampedW) / 2);
        const y = Math.round(monitor.y + monitor.height - clampedH);
        const rect = {x, y, width: clampedW, height: clampedH};
        this._lastValidRect = rect;
        return rect;
    }

    _buildUi() {
        this._bar = new St.BoxLayout({
            style_class: 'mediadock-bar',
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._container = new St.Bin({
            name: 'mediadock-container',
            reactive: true,
            child: this._bar,
        });

        this._container.connect('notify::width', () => this._applyAllocatedCenter());
        this._container.connect('notify::height', () => this._applyAllocatedCenter());

        this._container.connect('enter-event', () => {
            this._hovered = true;
            this._callbacks.onHoverChanged?.(true);
            return Clutter.EVENT_PROPAGATE;
        });

        this._container.connect('leave-event', () => {
            this._hovered = false;
            this._hideTooltip();
            this._mediaPopup.scheduleHide();
            this._callbacks.onHoverChanged?.(false);
            return Clutter.EVENT_PROPAGATE;
        });

        this._tooltip = new St.Label({
            style_class: 'mediadock-tooltip',
            visible: false,
        });
        Main.layoutManager.uiGroup.add_child(this._tooltip);

        Main.layoutManager.addChrome(this._container, {
            affectsStruts: false,
            trackFullscreen: true,
        });
    }

    _connectSignals() {
        const sub = (obj, sig, fn) => {
            const id = obj.connect(sig, fn);
            this._signalIds.push({obj, id});
        };

        sub(this._appFavorites, 'changed', () => this._scheduleRebuild());
        sub(this._appSystem, 'app-state-changed', () => this._scheduleRebuild());
        sub(this._windowTracker, 'notify::focus-app', () => this._updateFocusIndicators());
        sub(this._settings, 'changed::icon-size', () => this._scheduleRebuild());
        sub(Main.layoutManager, 'monitors-changed', () => this.reposition());
    }

    _scheduleRebuild() {
        if (this._rebuildTimeoutId)
            return;
        this._rebuildTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REBUILD_DEBOUNCE_MS, () => {
            this._rebuildTimeoutId = 0;
            this.rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    rebuild() {
        this._closeActiveMenu();
        this._hideTooltip();
        this._bar.destroy_all_children();
        this._appButtons.clear();

        const iconSize = this._settings.get_int('icon-size');
        const favorites = this._appFavorites.getFavorites();
        const favoriteIds = new Set(favorites.map(a => a.get_id()));

        const runningNonFavorites = this._appSystem.get_running().filter(app => {
            if (favoriteIds.has(app.get_id()))
                return false;
            return app.get_windows().some(w => !w.is_skip_taskbar());
        });

        for (const app of favorites)
            this._bar.add_child(this._createAppItem(app, iconSize));

        if (runningNonFavorites.length > 0 && favorites.length > 0) {
            this._bar.add_child(new St.Widget({
                style_class: 'mediadock-separator',
                y_expand: true,
            }));
        }

        for (const app of runningNonFavorites)
            this._bar.add_child(this._createAppItem(app, iconSize));

        // Separator + Show Apps button
        this._bar.add_child(new St.Widget({
            style_class: 'mediadock-separator',
            y_expand: true,
        }));
        this._bar.add_child(this._createShowAppsButton(iconSize));

        this._updateFocusIndicators();
        this.refreshMediaIndicators();
        this.reposition();
        this._callbacks.onGeometryChanged?.();
    }

    _createAppItem(app, iconSize) {
        const appId = app.get_id();
        const icon = app.create_icon_texture(iconSize);

        const dotsBox = new St.BoxLayout({
            style_class: 'mediadock-dots-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const runningDot = new St.Widget({
            style_class: 'mediadock-running-dot',
            visible: false,
        });
        const mediaDot = new St.Widget({
            style_class: 'mediadock-media-dot',
            visible: false,
        });
        dotsBox.add_child(runningDot);
        dotsBox.add_child(mediaDot);

        const itemBox = new St.BoxLayout({
            style_class: 'mediadock-item-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
        });
        itemBox.add_child(icon);
        itemBox.add_child(dotsBox);

        const btn = new St.Button({
            style_class: 'mediadock-item-btn',
            child: itemBox,
            reactive: true,
            can_focus: true,
            track_hover: true,
        });

        btn.connect('button-press-event', (_actor, event) => {
            const button = event.get_button();
            if (button === 3) {
                this._openContextMenu(btn, app);
                return Clutter.EVENT_STOP;
            }
            if (button === 2) {
                this._mediaPopup.hideImmediate();
                this._hideTooltip();
                app.open_new_window(-1);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        btn.connect('clicked', () => {
            this._closeActiveMenu();
            this._mediaPopup.hideImmediate();
            this._hideTooltip();
            this._activateOrLaunchApp(app);
        });

        btn.connect('enter-event', () => {
            if (this._menuOpen)
                return Clutter.EVENT_PROPAGATE;
            const player = this._mpris.getPlayerForApp(app);
            if (player) {
                this._hideTooltip();
                this._mediaPopup.scheduleShow(btn, app);
            } else {
                this._mediaPopup.scheduleHide();
                this._showTooltip(btn, app.get_name());
            }
            return Clutter.EVENT_PROPAGATE;
        });

        btn.connect('leave-event', () => {
            this._hideTooltip();
            this._mediaPopup.scheduleHide();
            return Clutter.EVENT_PROPAGATE;
        });

        btn.connect('scroll-event', (_actor, event) => {
            if (this._menuOpen)
                return Clutter.EVENT_PROPAGATE;
            const player = this._mpris.getPlayerForApp(app);
            if (!player)
                return Clutter.EVENT_PROPAGATE;
            this._hideTooltip();
            return this._mediaPopup.handleDockScroll(btn, app, event);
        });

        this._appButtons.set(appId, {btn, app, runningDot, mediaDot});
        return btn;
    }

    _createShowAppsButton(iconSize) {
        const symbolicSize = Math.max(20, Math.round(iconSize * 0.65));
        const icon = new St.Icon({
            icon_name: 'view-app-grid-symbolic',
            icon_size: symbolicSize,
        });

        const iconHolder = new St.Bin({
            width: iconSize,
            height: iconSize,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: icon,
        });

        const spacer = new St.Widget({
            style_class: 'mediadock-dots-box',
        });

        const box = new St.BoxLayout({
            style_class: 'mediadock-item-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(iconHolder);
        box.add_child(spacer);

        const btn = new St.Button({
            style_class: 'mediadock-item-btn',
            child: box,
            reactive: true,
            can_focus: true,
            track_hover: true,
        });

        btn.connect('clicked', () => {
            this._mediaPopup.hideImmediate();
            this._hideTooltip();
            Main.overview.showApps();
        });

        btn.connect('enter-event', () => {
            this._mediaPopup.scheduleHide();
            this._showTooltip(btn, 'Mostra applicazioni');
            return Clutter.EVENT_PROPAGATE;
        });

        btn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });

        return btn;
    }

    _activateOrLaunchApp(app) {
        const windows = app.get_windows().filter(w => !w.is_skip_taskbar());
        if (windows.length === 0) {
            app.open_new_window(-1);
            return;
        }

        const focusWin = global.display.focus_window;
        if (focusWin && windows.includes(focusWin) && windows.length > 1) {
            const idx = windows.indexOf(focusWin);
            const nextWin = windows[(idx + 1) % windows.length];
            Main.activateWindow(nextWin);
            return;
        }

        Main.activateWindow(windows[0]);
    }

    _openContextMenu(anchorBtn, app) {
        this._closeActiveMenu();
        this._mediaPopup.hideImmediate();
        this._hideTooltip();

        const menu = new PopupMenu.PopupMenu(anchorBtn, 0.5, St.Side.BOTTOM);
        Main.uiGroup.add_child(menu.actor);

        const manager = new PopupMenu.PopupMenuManager(anchorBtn);
        manager.addMenu(menu);

        if (app.can_open_new_window()) {
            menu.addAction('Nuova finestra', () => {
                app.open_new_window(-1);
            });
        }

        const appId = app.get_id();
        const isFav = this._appFavorites.isFavorite(appId);
        menu.addAction(isFav ? 'Rimuovi dai preferiti' : 'Aggiungi ai preferiti', () => {
            if (isFav)
                this._appFavorites.removeFavorite(appId);
            else
                this._appFavorites.addFavorite(appId);
        });

        if (app.state === Shell.AppState.RUNNING) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            menu.addAction('Esci', () => {
                app.request_quit();
            });
        }

        this._activeMenu = menu;
        this._activeMenuManager = manager;
        this._menuOpen = true;
        this._callbacks.onMenuStateChanged?.(true);

        menu.connect('open-state-changed', (_m, isOpen) => {
            if (!isOpen)
                this._closeActiveMenu();
        });

        menu.open(true);
    }

    _closeActiveMenu() {
        if (!this._activeMenu)
            return;
        const menu = this._activeMenu;
        this._activeMenu = null;
        this._activeMenuManager = null;
        this._menuOpen = false;
        menu.destroy();
        this._callbacks.onMenuStateChanged?.(false);
    }

    _updateFocusIndicators() {
        const focusApp = this._windowTracker.focus_app;
        for (const {btn, app, runningDot} of this._appButtons.values()) {
            const isRunning = app.state === Shell.AppState.RUNNING;
            const isFocused = Boolean(focusApp && focusApp.get_id() === app.get_id());

            runningDot.visible = isRunning;
            if (isFocused) {
                btn.add_style_class_name('focused');
                runningDot.add_style_class_name('focused');
            } else {
                btn.remove_style_class_name('focused');
                runningDot.remove_style_class_name('focused');
            }
        }
    }

    refreshMediaIndicators() {
        for (const {app, mediaDot} of this._appButtons.values()) {
            const player = this._mpris.getPlayerForApp(app);
            if (player) {
                mediaDot.visible = true;
                if (player.playbackStatus === 'Playing')
                    mediaDot.add_style_class_name('playing');
                else
                    mediaDot.remove_style_class_name('playing');
            } else {
                mediaDot.visible = false;
                mediaDot.remove_style_class_name('playing');
            }
        }
        this._mediaPopup.refreshIfVisible();
    }

    _showTooltip(anchorActor, text) {
        if (!text)
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        this._tooltip.text = text;
        this._tooltip.show();

        const [ax, ay] = anchorActor.get_transformed_position();
        const [aw] = anchorActor.get_transformed_size();
        const [, natW] = this._tooltip.get_preferred_width(-1);
        const [, natH] = this._tooltip.get_preferred_height(natW);

        let x = Math.round(ax + (aw - natW) / 2);
        x = Math.max(monitor.x + 8, Math.min(x, monitor.x + monitor.width - natW - 8));
        const y = Math.max(monitor.y + 8, Math.round(ay - natH - 8));

        this._tooltip.set_position(x, y);
    }

    _hideTooltip() {
        if (this._tooltip)
            this._tooltip.hide();
    }

    _applyAllocatedCenter() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this._container || !this._container.visible)
            return;
        const w = Math.round(this._container.width);
        const h = Math.round(this._container.height);
        if (w <= 0 || h <= 0)
            return;
        const x = Math.round(monitor.x + (monitor.width - w) / 2);
        const y = Math.round(monitor.y + monitor.height - h);
        this._lastValidRect = {x, y, width: w, height: h};
        if (Math.round(this._container.x) !== x || Math.round(this._container.y) !== y)
            this._container.set_position(x, y);
    }

    reposition() {
        if (!this._container || !this._container.visible)
            return;
        const rect = this.getRestingRect();
        if (!rect)
            return;
        if (Math.round(this._container.x) !== rect.x || Math.round(this._container.y) !== rect.y)
            this._container.set_position(rect.x, rect.y);
    }

    destroy() {
        if (this._rebuildTimeoutId) {
            GLib.Source.remove(this._rebuildTimeoutId);
            this._rebuildTimeoutId = 0;
        }
        this._closeActiveMenu();
        for (const {obj, id} of this._signalIds)
            obj.disconnect(id);
        this._signalIds = [];
        this._appButtons.clear();

        if (this._tooltip) {
            Main.layoutManager.uiGroup.remove_child(this._tooltip);
            this._tooltip.destroy();
            this._tooltip = null;
        }
        if (this._container) {
            Main.layoutManager.removeChrome(this._container);
            this._container.destroy();
            this._container = null;
        }
    }
}
