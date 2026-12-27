import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

const GENERIC_TOKENS = new Set([
    'app',
    'application',
    'browser',
    'client',
    'com',
    'desktop',
    'flatpak',
    'gnome',
    'io',
    'media',
    'net',
    'org',
    'player',
    'snap',
    'web',
]);

function normalize(str) {
    if (!str)
        return '';
    return str.toLowerCase().replace(/\.desktop$/, '').trim();
}

function extractTokens(str) {
    const norm = normalize(str);
    if (!norm)
        return [];
    return norm
        .split(/[\s._\-:/]+/)
        .filter(tok => tok.length >= 3 && !GENERIC_TOKENS.has(tok));
}

export class VolumeController {
    constructor(mprisManager, onChanged) {
        this._mpris = mprisManager;
        this._onChanged = onChanged;
        this._destroyed = false;

        this._control = Volume.getMixerControl();
        this._controlSignalIds = [];
        this._watchedStreams = new Map(); // stream -> [signalIds]

        if (this._control) {
            const sub = (sig, fn) => {
                const id = this._control.connect(sig, fn);
                this._controlSignalIds.push(id);
            };
            sub('state-changed', () => this._emitChanged());
            sub('stream-added', () => this._emitChanged());
            sub('stream-removed', () => this._emitChanged());
            sub('default-sink-changed', () => this._emitChanged());
        }
    }

    _emitChanged() {
        if (!this._destroyed && this._onChanged)
            this._onChanged();
    }

    _getMaxNorm() {
        if (!this._control)
            return 65536;
        const maxNorm = this._control.get_vol_max_norm();
        return maxNorm > 0 ? maxNorm : 65536;
    }

    _collectIdentifiers(app, player) {
        const exact = new Set();
        const tokens = new Set();

        const add = value => {
            const norm = normalize(value);
            if (!norm)
                return;
            exact.add(norm);
            for (const tok of extractTokens(norm))
                tokens.add(tok);
        };

        if (app) {
            add(app.get_id());
            add(app.get_name());
        }

        if (player) {
            add(player.desktopEntry);
            add(player.identity);
            if (player.busName) {
                const suffix = player.busName.replace(/^org\.mpris\.MediaPlayer2\./, '').split('.')[0];
                add(suffix);
            }
        }

        return {exact, tokens};
    }

    _findAppStreams(app, player) {
        if (!this._control)
            return [];

        let sinkInputs = [];
        try {
            sinkInputs = this._control.get_sink_inputs() || [];
        } catch {
            return [];
        }

        if (sinkInputs.length === 0)
            return [];

        const {exact, tokens} = this._collectIdentifiers(app, player);
        if (exact.size === 0 && tokens.size === 0)
            return [];

        const exactMatches = [];
        const tokenMatches = [];

        for (const stream of sinkInputs) {
            const fields = [
                normalize(stream.get_application_id?.()),
                normalize(stream.get_name?.()),
                normalize(stream.get_icon_name?.()),
            ].filter(Boolean);

            if (fields.length === 0)
                continue;

            let matchedExact = false;
            for (const field of fields) {
                if (exact.has(field)) {
                    matchedExact = true;
                    break;
                }
                const lastSeg = field.split('.').pop();
                if (lastSeg && lastSeg.length >= 3 && !GENERIC_TOKENS.has(lastSeg) && exact.has(lastSeg)) {
                    matchedExact = true;
                    break;
                }
            }

            if (matchedExact) {
                exactMatches.push(stream);
                continue;
            }

            const streamTokens = new Set();
            for (const field of fields) {
                for (const tok of extractTokens(field))
                    streamTokens.add(tok);
            }

            let matchedToken = false;
            for (const tok of tokens) {
                if (streamTokens.has(tok)) {
                    matchedToken = true;
                    break;
                }
            }

            if (matchedToken)
                tokenMatches.push(stream);
        }

        return exactMatches.length > 0 ? exactMatches : tokenMatches;
    }

    _resolveTarget(app, player) {
        // Priority 1: Per-app PipeWire/PulseAudio sink-input stream(s)
        const appStreams = this._findAppStreams(app, player);
        if (appStreams.length > 0) {
            return {
                source: 'app',
                streams: appStreams,
                player,
            };
        }

        // Priority 2: MPRIS2 player Volume property (if exposed)
        if (player && typeof player.volume === 'number' && Number.isFinite(player.volume)) {
            return {
                source: 'mpris',
                streams: [],
                player,
            };
        }

        // Priority 3: System default output sink
        const defaultSink = this._control?.get_default_sink?.() || null;
        if (defaultSink) {
            return {
                source: 'system',
                streams: [defaultSink],
                player,
            };
        }

        return null;
    }

    watchTarget(app, player) {
        const target = this._resolveTarget(app, player);
        const nextStreams = new Set(target?.streams ?? []);

        // Disconnect streams no longer watched
        for (const [stream, ids] of this._watchedStreams.entries()) {
            if (!nextStreams.has(stream)) {
                for (const id of ids) {
                    try {
                        stream.disconnect(id);
                    } catch {
                        // Stream may already be finalized
                    }
                }
                this._watchedStreams.delete(stream);
            }
        }

        // Connect newly watched streams
        for (const stream of nextStreams) {
            if (this._watchedStreams.has(stream))
                continue;
            const ids = [
                stream.connect('notify::volume', () => this._emitChanged()),
                stream.connect('notify::is-muted', () => this._emitChanged()),
            ];
            this._watchedStreams.set(stream, ids);
        }
    }

    unwatchAll() {
        for (const [stream, ids] of this._watchedStreams.entries()) {
            for (const id of ids) {
                try {
                    stream.disconnect(id);
                } catch {
                    // Ignore finalized stream
                }
            }
        }
        this._watchedStreams.clear();
    }

    getState(app, player) {
        const target = this._resolveTarget(app, player);
        if (!target)
            return null;

        if (target.source === 'mpris') {
            const vol = Math.max(0, Math.min(1, target.player.volume));
            return {
                volume: vol,
                muted: vol <= 0.001,
                source: 'mpris',
            };
        }

        const maxNorm = this._getMaxNorm();
        const primary = target.streams.find(s => !s.is_muted) ?? target.streams[0];
        const rawVol = primary.volume ?? 0;
        const normalized = Math.max(0, Math.min(1, rawVol / maxNorm));
        const allMuted = target.streams.every(s => Boolean(s.is_muted));

        return {
            volume: normalized,
            muted: allMuted,
            source: target.source,
        };
    }

    setVolume(app, player, value) {
        const target = this._resolveTarget(app, player);
        if (!target)
            return null;

        const clamped = Math.max(0, Math.min(1, value));

        if (target.source === 'mpris') {
            this._mpris?.setVolume(target.player.busName, clamped);
            target.player.volume = clamped;
            return {
                volume: clamped,
                muted: clamped <= 0.001,
                source: 'mpris',
            };
        }

        const maxNorm = this._getMaxNorm();
        const targetVol = Math.round(clamped * maxNorm);

        for (const stream of target.streams) {
            if (targetVol > 0 && stream.is_muted)
                stream.change_is_muted(false);
            stream.volume = targetVol;
            stream.push_volume();
        }

        return {
            volume: clamped,
            muted: targetVol === 0,
            source: target.source,
        };
    }

    adjustVolume(app, player, delta) {
        const state = this.getState(app, player);
        if (!state)
            return null;

        const base = state.muted && delta > 0 ? 0 : state.volume;
        return this.setVolume(app, player, base + delta);
    }

    toggleMute(app, player) {
        const target = this._resolveTarget(app, player);
        if (!target)
            return null;

        if (target.source === 'mpris') {
            const current = Math.max(0, Math.min(1, target.player.volume));
            if (current > 0.001) {
                target.player._preMuteVolume = current;
                return this.setVolume(app, player, 0);
            }
            const restore = target.player._preMuteVolume ?? 0.5;
            return this.setVolume(app, player, restore);
        }

        const allMuted = target.streams.every(s => Boolean(s.is_muted));
        const nextMuted = !allMuted;
        for (const stream of target.streams)
            stream.change_is_muted(nextMuted);

        return this.getState(app, player);
    }

    destroy() {
        this._destroyed = true;
        this.unwatchAll();
        if (this._control) {
            for (const id of this._controlSignalIds) {
                try {
                    this._control.disconnect(id);
                } catch {
                    // Ignore
                }
            }
            this._controlSignalIds = [];
            this._control = null;
        }
        this._mpris = null;
        this._onChanged = null;
    }
}
