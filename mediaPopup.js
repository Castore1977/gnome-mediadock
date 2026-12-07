import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SHOW_DELAY_MS = 120;
const HIDE_DELAY_MS = 220;
const POPUP_MARGIN_PX = 10;

export class MediaPopup {
    constructor(mprisManager, onVisibilityChanged) {
        this._mpris = mprisManager;
        this._onVisibilityChanged = onVisibilityChanged;
        this._visible = false;
        this._hovered = false;
        this._anchorActor = null;
        this._currentApp = null;
        this._currentBusName = null;
        this._lastArtUrl = null;
        this._showTimeoutId = 0;
        this._hideTimeoutId = 0;

        this._buildUi();
        Main.layoutManager.uiGroup.add_child(this._actor);
    }

    get isVisible() {
        return this._visible;
    }

    _buildUi() {
        this._actor = new St.BoxLayout({
            style_class: 'mediadock-media-popup',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            visible: false,
            opacity: 0,
        });

        this._actor.connect('enter-event', () => {
            this._hovered = true;
            this._cancelHide();
            return Clutter.EVENT_PROPAGATE;
        });

        this._actor.connect('leave-event', () => {
            this._hovered = false;
            this.scheduleHide();
            return Clutter.EVENT_PROPAGATE;
        });

        // Header: cover art + track metadata
        const header = new St.BoxLayout({
            style_class: 'mediadock-media-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._artBox = new St.Bin({
            style_class: 'mediadock-media-art-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._artBox);

        const metaBox = new St.BoxLayout({
            style_class: 'mediadock-media-meta',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._titleLabel = new St.Label({
            style_class: 'mediadock-media-title',
            text: '',
            x_expand: true,
        });
        this._titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._artistLabel = new St.Label({
            style_class: 'mediadock-media-artist',
            text: '',
            x_expand: true,
        });
        this._artistLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        metaBox.add_child(this._titleLabel);
        metaBox.add_child(this._artistLabel);
        header.add_child(metaBox);
        this._actor.add_child(header);

        // Controls row: Prev / PlayPause / Next
        const controls = new St.BoxLayout({
            style_class: 'mediadock-media-controls',
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._prevBtn = this._createControlButton('media-skip-backward-symbolic', false, () => {
            if (this._currentBusName)
                this._mpris.callMethod(this._currentBusName, 'Previous');
        });

        this._playPauseIcon = new St.Icon({
            icon_name: 'media-playback-start-symbolic',
            icon_size: 18,
        });
        this._playPauseBtn = new St.Button({
            style_class: 'mediadock-ctrl-btn primary',
            child: this._playPauseIcon,
            can_focus: true,
        });
        this._playPauseBtn.connect('clicked', () => {
            if (this._currentBusName)
                this._mpris.callMethod(this._currentBusName, 'PlayPause');
        });

        this._nextBtn = this._createControlButton('media-skip-forward-symbolic', false, () => {
            if (this._currentBusName)
                this._mpris.callMethod(this._currentBusName, 'Next');
        });

        controls.add_child(this._prevBtn);
        controls.add_child(this._playPauseBtn);
        controls.add_child(this._nextBtn);
        this._actor.add_child(controls);
    }

    _createControlButton(iconName, isPrimary, onClicked) {
        const btn = new St.Button({
            style_class: isPrimary ? 'mediadock-ctrl-btn primary' : 'mediadock-ctrl-btn',
            child: new St.Icon({icon_name: iconName, icon_size: 16}),
            can_focus: true,
        });
        btn.connect('clicked', onClicked);
        return btn;
    }

    scheduleShow(anchorActor, app) {
        this._cancelHide();
        this._cancelShow();

        const player = this._mpris.getPlayerForApp(app);
        if (!player) {
            this.hideImmediate();
            return;
        }

        if (this._visible && this._currentApp === app) {
            this._anchorActor = anchorActor;
            this._updateContent(player, app);
            this._positionAbove(anchorActor);
            return;
        }

        this._showTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SHOW_DELAY_MS, () => {
            this._showTimeoutId = 0;
            const livePlayer = this._mpris.getPlayerForApp(app);
            if (!livePlayer)
                return GLib.SOURCE_REMOVE;
            this._showNow(anchorActor, app, livePlayer);
            return GLib.SOURCE_REMOVE;
        });
    }

    scheduleHide() {
        this._cancelShow();
        if (this._hideTimeoutId || !this._visible)
            return;

        this._hideTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HIDE_DELAY_MS, () => {
            this._hideTimeoutId = 0;
            if (!this._hovered)
                this._hideNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    hideImmediate() {
        this._cancelShow();
        this._cancelHide();
        this._hovered = false;
        if (!this._visible)
            return;
        this._visible = false;
        this._currentApp = null;
        this._currentBusName = null;
        this._anchorActor = null;
        this._actor.remove_all_transitions();
        this._actor.hide();
        this._actor.opacity = 0;
        this._onVisibilityChanged?.(false);
    }

    refreshIfVisible() {
        if (!this._visible || !this._currentApp)
            return;
        const player = this._mpris.getPlayerForApp(this._currentApp);
        if (!player) {
            this.hideImmediate();
            return;
        }
        this._updateContent(player, this._currentApp);
    }

    _showNow(anchorActor, app, player) {
        this._anchorActor = anchorActor;
        this._currentApp = app;
        this._updateContent(player, app);

        const wasVisible = this._visible;
        this._visible = true;
        this._actor.remove_all_transitions();
        this._actor.show();
        this._positionAbove(anchorActor);
        this._actor.ease({
            opacity: 255,
            duration: 130,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        if (!wasVisible)
            this._onVisibilityChanged?.(true);
    }

    _hideNow() {
        if (!this._visible)
            return;
        this._visible = false;
        this._currentApp = null;
        this._currentBusName = null;
        this._anchorActor = null;

        this._actor.remove_all_transitions();
        this._actor.ease({
            opacity: 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._visible)
                    this._actor.hide();
            },
        });
        this._onVisibilityChanged?.(false);
    }

    _updateContent(player, app) {
        this._currentBusName = player.busName;

        const title = player.title || player.identity || app.get_name();
        const artist = player.artist || (player.playbackStatus === 'Playing' ? 'In riproduzione' : 'In pausa');
        this._titleLabel.text = title;
        this._artistLabel.text = artist;

        const isPlaying = player.playbackStatus === 'Playing';
        this._playPauseIcon.icon_name = isPlaying
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';

        const canToggle = isPlaying ? player.canPause : player.canPlay;
        this._playPauseBtn.reactive = canToggle;
        this._playPauseBtn.opacity = canToggle ? 255 : 90;

        this._prevBtn.reactive = player.canGoPrevious;
        this._prevBtn.opacity = player.canGoPrevious ? 255 : 90;

        this._nextBtn.reactive = player.canGoNext;
        this._nextBtn.opacity = player.canGoNext ? 255 : 90;

        this._updateArt(player.artUrl);
    }

    _updateArt(artUrl) {
        if (artUrl === this._lastArtUrl && this._artBox.child)
            return;
        this._lastArtUrl = artUrl;

        if (artUrl && artUrl.startsWith('file://')) {
            try {
                const file = Gio.File.new_for_uri(artUrl);
                if (file.query_exists(null)) {
                    this._artBox.set_child(new St.Icon({
                        gicon: new Gio.FileIcon({file}),
                        icon_size: 44,
                        style_class: 'mediadock-media-art',
                    }));
                    return;
                }
            } catch {
                // Fall back to symbolic icon
            }
        }

        this._artBox.set_child(new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 22,
        }));
    }

    _positionAbove(anchorActor) {
        if (!anchorActor)
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const [ax, ay] = anchorActor.get_transformed_position();
        const [aw] = anchorActor.get_transformed_size();
        const [, natW] = this._actor.get_preferred_width(-1);
        const [, natH] = this._actor.get_preferred_height(natW);

        let x = Math.round(ax + (aw - natW) / 2);
        const minX = monitor.x + 8;
        const maxX = monitor.x + monitor.width - natW - 8;
        x = Math.max(minX, Math.min(x, maxX));

        const y = Math.max(monitor.y + 8, Math.round(ay - natH - POPUP_MARGIN_PX));
        this._actor.set_position(x, y);
    }

    _cancelShow() {
        if (this._showTimeoutId) {
            GLib.Source.remove(this._showTimeoutId);
            this._showTimeoutId = 0;
        }
    }

    _cancelHide() {
        if (this._hideTimeoutId) {
            GLib.Source.remove(this._hideTimeoutId);
            this._hideTimeoutId = 0;
        }
    }

    destroy() {
        this._cancelShow();
        this._cancelHide();
        if (this._actor) {
            Main.layoutManager.uiGroup.remove_child(this._actor);
            this._actor.destroy();
            this._actor = null;
        }
        this._mpris = null;
        this._onVisibilityChanged = null;
    }
}
