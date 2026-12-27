import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

const SHOW_DELAY_MS = 120;
const HIDE_DELAY_MS = 220;
const POPUP_MARGIN_PX = 10;
const VOLUME_SCROLL_STEP = 0.05;
const VOLUME_SMOOTH_MAX_DELTA = 0.15;
const PROGRESS_TICK_MS = 1000;
const SEEK_SCROLL_STEP_US = 5_000_000;

function formatTimeUs(us) {
    const totalSec = Math.max(0, Math.floor(us / 1_000_000));
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad2 = n => (n < 10 ? `0${n}` : `${n}`);
    if (hours > 0)
        return `${hours}:${pad2(mins)}:${pad2(secs)}`;
    return `${mins}:${pad2(secs)}`;
}

function volumeIconName(volume, muted) {
    if (muted || volume <= 0.001)
        return 'audio-volume-muted-symbolic';
    if (volume < 0.34)
        return 'audio-volume-low-symbolic';
    if (volume < 0.67)
        return 'audio-volume-medium-symbolic';
    return 'audio-volume-high-symbolic';
}

export class MediaPopup {
    constructor(mprisManager, volumeController, onVisibilityChanged) {
        this._mpris = mprisManager;
        this._volume = volumeController;
        this._onVisibilityChanged = onVisibilityChanged;
        this._visible = false;
        this._hovered = false;
        this._updatingVolume = false;
        this._draggingSlider = false;
        this._updatingProgress = false;
        this._draggingProgress = false;
        this._anchorActor = null;
        this._currentApp = null;
        this._currentBusName = null;
        this._lastArtUrl = null;
        this._lastPositionSyncKey = '';
        this._showTimeoutId = 0;
        this._hideTimeoutId = 0;
        this._progressTickId = 0;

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
            if (!this._isDragging())
                this.scheduleHide();
            return Clutter.EVENT_PROPAGATE;
        });

        this._actor.connect('scroll-event', (_actor, event) => this._handlePopupScroll(event));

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

        // Progress row: elapsed label + seek slider + duration label
        this._progressRow = new St.BoxLayout({
            style_class: 'mediadock-progress-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._elapsedLabel = new St.Label({
            style_class: 'mediadock-time-label elapsed',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._progressSlider = new Slider(0);
        this._progressSlider.add_style_class_name('mediadock-progress-slider');
        this._progressSlider.x_expand = true;
        this._progressSlider.y_align = Clutter.ActorAlign.CENTER;
        this._progressSlider.connect('notify::value', () => {
            if (this._updatingProgress || !this._currentApp)
                return;
            const player = this._mpris.getPlayerForApp(this._currentApp);
            if (!player || player.lengthUs <= 0)
                return;
            const targetUs = Math.round(this._progressSlider.value * player.lengthUs);
            this._elapsedLabel.text = formatTimeUs(targetUs);
            if (!this._draggingProgress && player.canSeek)
                this._mpris.setPosition(player.busName, targetUs);
        });
        this._progressSlider.connect('drag-begin', () => {
            this._draggingProgress = true;
            this._cancelHide();
        });
        this._progressSlider.connect('drag-end', () => {
            this._draggingProgress = false;
            if (this._currentApp) {
                const player = this._mpris.getPlayerForApp(this._currentApp);
                if (player && player.lengthUs > 0 && player.canSeek) {
                    const targetUs = Math.round(this._progressSlider.value * player.lengthUs);
                    this._mpris.setPosition(player.busName, targetUs);
                    this._applyProgressState(player, false);
                }
            }
            if (!this._hovered)
                this.scheduleHide();
        });
        this._progressSlider.connect('scroll-event', (_actor, event) => this._handleProgressScroll(event));

        this._durationLabel = new St.Label({
            style_class: 'mediadock-time-label duration',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._progressRow.add_child(this._elapsedLabel);
        this._progressRow.add_child(this._progressSlider);
        this._progressRow.add_child(this._durationLabel);
        this._actor.add_child(this._progressRow);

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

        // Volume row: Mute button + Slider + Percentage label
        this._volumeRow = new St.BoxLayout({
            style_class: 'mediadock-volume-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._muteIcon = new St.Icon({
            icon_name: 'audio-volume-medium-symbolic',
            icon_size: 15,
        });
        this._muteBtn = new St.Button({
            style_class: 'mediadock-volume-btn',
            child: this._muteIcon,
            can_focus: true,
        });
        this._muteBtn.connect('clicked', () => {
            if (!this._currentApp)
                return;
            const player = this._mpris.getPlayerForApp(this._currentApp);
            const state = this._volume?.toggleMute(this._currentApp, player);
            if (state)
                this._applyVolumeState(state);
        });

        this._volumeSlider = new Slider(0);
        this._volumeSlider.add_style_class_name('mediadock-volume-slider');
        this._volumeSlider.x_expand = true;
        this._volumeSlider.y_align = Clutter.ActorAlign.CENTER;
        this._volumeSlider.connect('notify::value', () => {
            if (this._updatingVolume || !this._currentApp)
                return;
            const player = this._mpris.getPlayerForApp(this._currentApp);
            const state = this._volume?.setVolume(this._currentApp, player, this._volumeSlider.value);
            if (state)
                this._applyVolumeState(state, false);
        });
        this._volumeSlider.connect('drag-begin', () => {
            this._draggingSlider = true;
            this._cancelHide();
        });
        this._volumeSlider.connect('drag-end', () => {
            this._draggingSlider = false;
            if (!this._hovered)
                this.scheduleHide();
        });
        this._volumeSlider.connect('scroll-event', (_actor, event) => this._handlePopupScroll(event));

        this._volumeLabel = new St.Label({
            style_class: 'mediadock-volume-label',
            text: '0%',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._volumeRow.add_child(this._muteBtn);
        this._volumeRow.add_child(this._volumeSlider);
        this._volumeRow.add_child(this._volumeLabel);
        this._actor.add_child(this._volumeRow);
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
            if (!this._hovered && !this._isDragging())
                this._hideNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _isDragging() {
        return this._draggingSlider || this._draggingProgress;
    }

    hideImmediate() {
        this._cancelShow();
        this._cancelHide();
        this._stopProgressTick();
        this._hovered = false;
        this._draggingSlider = false;
        this._draggingProgress = false;
        this._lastPositionSyncKey = '';
        this._volume?.unwatchAll();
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

    refreshVolumeIfVisible() {
        if (!this._visible || !this._currentApp || this._draggingSlider)
            return;
        const player = this._mpris.getPlayerForApp(this._currentApp);
        if (!player)
            return;
        this._volume?.watchTarget(this._currentApp, player);
        this._updateVolumeUi(this._currentApp, player);
    }

    handleDockScroll(anchorActor, app, event) {
        const player = this._mpris.getPlayerForApp(app);
        if (!player)
            return Clutter.EVENT_PROPAGATE;

        const delta = this._scrollDeltaFromEvent(event);
        if (delta === 0)
            return Clutter.EVENT_STOP;

        const state = this._volume?.adjustVolume(app, player, delta);
        this._cancelHide();
        this._cancelShow();

        if (!this._visible || this._currentApp !== app) {
            this._showNow(anchorActor, app, player);
            if (state)
                this._applyVolumeState(state);
        } else {
            this._anchorActor = anchorActor;
            if (state)
                this._applyVolumeState(state);
        }
        return Clutter.EVENT_STOP;
    }

    _handlePopupScroll(event) {
        if (!this._currentApp)
            return Clutter.EVENT_PROPAGATE;
        const delta = this._scrollDeltaFromEvent(event);
        if (delta === 0)
            return Clutter.EVENT_STOP;

        const player = this._mpris.getPlayerForApp(this._currentApp);
        const state = this._volume?.adjustVolume(this._currentApp, player, delta);
        if (state)
            this._applyVolumeState(state);
        return Clutter.EVENT_STOP;
    }

    _handleProgressScroll(event) {
        if (!this._currentApp)
            return Clutter.EVENT_PROPAGATE;
        const player = this._mpris.getPlayerForApp(this._currentApp);
        if (!player || player.lengthUs <= 0 || !player.canSeek)
            return Clutter.EVENT_STOP;

        const delta = this._scrollDeltaFromEvent(event);
        if (delta === 0)
            return Clutter.EVENT_STOP;

        const stepSign = delta > 0 ? 1 : -1;
        const currentUs = this._mpris.getEstimatedPositionUs(player);
        const targetUs = Math.max(0, Math.min(player.lengthUs, currentUs + stepSign * SEEK_SCROLL_STEP_US));
        this._mpris.setPosition(player.busName, targetUs);
        this._applyProgressState(player);
        return Clutter.EVENT_STOP;
    }

    _scrollDeltaFromEvent(event) {
        const direction = event.get_scroll_direction();
        if (direction === Clutter.ScrollDirection.UP || direction === Clutter.ScrollDirection.RIGHT)
            return VOLUME_SCROLL_STEP;
        if (direction === Clutter.ScrollDirection.DOWN || direction === Clutter.ScrollDirection.LEFT)
            return -VOLUME_SCROLL_STEP;
        if (direction === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            const raw = Math.abs(dy) >= Math.abs(dx) ? -dy : dx;
            if (raw === 0)
                return 0;
            const scaled = raw * VOLUME_SCROLL_STEP;
            return Math.max(-VOLUME_SMOOTH_MAX_DELTA, Math.min(VOLUME_SMOOTH_MAX_DELTA, scaled));
        }
        return 0;
    }

    _showNow(anchorActor, app, player) {
        this._anchorActor = anchorActor;
        this._currentApp = app;

        const wasVisible = this._visible;
        this._visible = true;
        this._updateContent(player, app, true);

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
        this._stopProgressTick();
        this._draggingSlider = false;
        this._draggingProgress = false;
        this._lastPositionSyncKey = '';
        this._volume?.unwatchAll();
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

    _updateContent(player, app, forcePositionFetch = false) {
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
        this._updateProgressUi(player, forcePositionFetch);
        this._volume?.watchTarget(app, player);
        this._updateVolumeUi(app, player);
    }

    _updateProgressUi(player, forceFetch = false) {
        const wasVisible = this._progressRow.visible;
        const hasLength = Boolean(player && player.lengthUs > 0);
        this._progressRow.visible = hasLength;

        if (!hasLength) {
            this._stopProgressTick();
            if (wasVisible && this._visible && this._anchorActor)
                this._positionAbove(this._anchorActor);
            return;
        }

        const canSeek = Boolean(player.canSeek);
        this._progressSlider.reactive = canSeek;
        this._progressSlider.can_focus = canSeek;
        if (canSeek)
            this._progressSlider.remove_style_class_name('readonly');
        else
            this._progressSlider.add_style_class_name('readonly');

        if (!this._draggingProgress)
            this._applyProgressState(player);

        const syncKey = `${player.busName}|${player.trackId}|${player.title}|${player.playbackStatus}`;
        if (forceFetch || syncKey !== this._lastPositionSyncKey) {
            this._lastPositionSyncKey = syncKey;
            const targetBus = player.busName;
            this._mpris.fetchPosition(targetBus, updatedPlayer => {
                if (!this._visible || this._draggingProgress || this._currentBusName !== targetBus)
                    return;
                this._applyProgressState(updatedPlayer);
            });
        }

        if (this._visible && player.playbackStatus === 'Playing')
            this._startProgressTick();
        else
            this._stopProgressTick();

        if (!wasVisible && this._visible && this._anchorActor)
            this._positionAbove(this._anchorActor);
    }

    _applyProgressState(player, syncSlider = true) {
        if (!player || player.lengthUs <= 0)
            return;
        const posUs = this._mpris.getEstimatedPositionUs(player);
        const fraction = Math.max(0, Math.min(1, posUs / player.lengthUs));

        this._elapsedLabel.text = formatTimeUs(posUs);
        this._durationLabel.text = formatTimeUs(player.lengthUs);

        if (syncSlider) {
            this._updatingProgress = true;
            this._progressSlider.value = fraction;
            this._updatingProgress = false;
        }
    }

    _startProgressTick() {
        if (this._progressTickId)
            return;
        this._progressTickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PROGRESS_TICK_MS, () => {
            if (!this._visible || !this._currentApp) {
                this._progressTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const player = this._mpris.getPlayerForApp(this._currentApp);
            if (!player || player.lengthUs <= 0 || player.playbackStatus !== 'Playing') {
                this._progressTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (!this._draggingProgress)
                this._applyProgressState(player);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopProgressTick() {
        if (this._progressTickId) {
            GLib.Source.remove(this._progressTickId);
            this._progressTickId = 0;
        }
    }

    _updateVolumeUi(app, player) {
        const state = this._volume?.getState(app, player);
        if (!state) {
            this._volumeRow.visible = false;
            return;
        }
        this._volumeRow.visible = true;
        this._applyVolumeState(state);
    }

    _applyVolumeState(state, syncSlider = true) {
        const vol = Math.max(0, Math.min(1, state.volume));
        const effectiveVol = state.muted ? 0 : vol;
        const pct = Math.round(effectiveVol * 100);

        this._muteIcon.icon_name = volumeIconName(vol, state.muted);
        this._volumeLabel.text = `${pct}%`;

        if (syncSlider) {
            this._updatingVolume = true;
            this._volumeSlider.value = effectiveVol;
            this._updatingVolume = false;
        }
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
        this._stopProgressTick();
        this._volume?.unwatchAll();
        if (this._actor) {
            Main.layoutManager.uiGroup.remove_child(this._actor);
            this._actor.destroy();
            this._actor = null;
        }
        this._mpris = null;
        this._volume = null;
        this._onVisibilityChanged = null;
    }
}
