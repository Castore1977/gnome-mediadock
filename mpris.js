import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const DBUS_IFACE = 'org.freedesktop.DBus';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_IFACE = 'org.mpris.MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

const IGNORED_PREFIXES = [
    'org.mpris.MediaPlayer2.GSConnect',
];

function isIgnoredBus(busName) {
    return IGNORED_PREFIXES.some(prefix => busName.startsWith(prefix));
}

function readParentPids(pid, maxDepth = 3) {
    const pids = new Set();
    let current = pid;
    for (let i = 0; i < maxDepth && current > 1; i++) {
        pids.add(current);
        try {
            const [ok, bytes] = GLib.file_get_contents(`/proc/${current}/stat`);
            if (!ok)
                break;
            const text = new TextDecoder().decode(bytes);
            const rparen = text.lastIndexOf(')');
            if (rparen === -1)
                break;
            const fields = text.slice(rparen + 2).split(' ');
            const ppid = Number.parseInt(fields[1], 10);
            if (!Number.isFinite(ppid) || ppid <= 1 || pids.has(ppid))
                break;
            current = ppid;
        } catch {
            break;
        }
    }
    return pids;
}

function unpackVariantValue(variant) {
    return variant ? variant.recursiveUnpack() : null;
}

function normalizeId(str) {
    if (!str)
        return '';
    return str.toLowerCase().replace(/\.desktop$/, '').trim();
}

export class MprisManager {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._destroyed = false;
        this._players = new Map();       // busName -> player state
        this._ownerToBus = new Map();    // uniqueName (:1.xxx) -> busName
        this._bus = Gio.DBus.session;

        this._nameOwnerSubId = this._bus.signal_subscribe(
            DBUS_NAME,
            DBUS_IFACE,
            'NameOwnerChanged',
            DBUS_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            this._onNameOwnerChanged.bind(this)
        );

        this._propsSubId = this._bus.signal_subscribe(
            null,
            PROPS_IFACE,
            'PropertiesChanged',
            MPRIS_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            this._onPropertiesChanged.bind(this)
        );

        this._seekedSubId = this._bus.signal_subscribe(
            null,
            MPRIS_PLAYER_IFACE,
            'Seeked',
            MPRIS_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            this._onSeeked.bind(this)
        );

        this._discoverExistingPlayers();
    }

    destroy() {
        this._destroyed = true;
        if (this._nameOwnerSubId) {
            this._bus.signal_unsubscribe(this._nameOwnerSubId);
            this._nameOwnerSubId = 0;
        }
        if (this._propsSubId) {
            this._bus.signal_unsubscribe(this._propsSubId);
            this._propsSubId = 0;
        }
        if (this._seekedSubId) {
            this._bus.signal_unsubscribe(this._seekedSubId);
            this._seekedSubId = 0;
        }
        this._players.clear();
        this._ownerToBus.clear();
        this._onChanged = null;
    }

    _emitChanged() {
        if (!this._destroyed && this._onChanged)
            this._onChanged();
    }

    _discoverExistingPlayers() {
        this._bus.call(
            DBUS_NAME,
            DBUS_PATH,
            DBUS_IFACE,
            'ListNames',
            null,
            GLib.VariantType.new('(as)'),
            Gio.DBusCallFlags.NONE,
            3000,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [names] = reply.deepUnpack();
                    for (const name of names) {
                        if (name.startsWith(MPRIS_PREFIX) && !isIgnoredBus(name))
                            this._addPlayer(name, null);
                    }
                } catch {
                    // Ignore transient D-Bus discovery errors
                }
            }
        );
    }

    _onNameOwnerChanged(_conn, _sender, _path, _iface, _sig, params) {
        if (this._destroyed)
            return;
        const [name, oldOwner, newOwner] = params.deepUnpack();
        if (!name.startsWith(MPRIS_PREFIX) || isIgnoredBus(name))
            return;

        if (oldOwner)
            this._ownerToBus.delete(oldOwner);

        if (newOwner) {
            this._addPlayer(name, newOwner);
        } else {
            this._players.delete(name);
            this._emitChanged();
        }
    }

    _addPlayer(busName, knownOwner) {
        const player = {
            busName,
            owner: knownOwner || null,
            pid: 0,
            pids: new Set(),
            identity: '',
            desktopEntry: '',
            playbackStatus: 'Stopped',
            title: '',
            artist: '',
            artUrl: '',
            trackId: '',
            lengthUs: 0,
            positionUs: 0,
            positionTimestamp: 0,
            rate: 1.0,
            canPlay: true,
            canPause: true,
            canGoNext: true,
            canGoPrevious: true,
            canSeek: false,
            canControl: true,
            volume: null,
            updatedAt: Date.now(),
        };
        this._players.set(busName, player);

        if (knownOwner) {
            this._ownerToBus.set(knownOwner, busName);
        } else {
            this._bus.call(
                DBUS_NAME,
                DBUS_PATH,
                DBUS_IFACE,
                'GetNameOwner',
                new GLib.Variant('(s)', [busName]),
                GLib.VariantType.new('(s)'),
                Gio.DBusCallFlags.NONE,
                2000,
                null,
                (conn, res) => {
                    if (this._destroyed || !this._players.has(busName))
                        return;
                    try {
                        const [owner] = conn.call_finish(res).deepUnpack();
                        player.owner = owner;
                        this._ownerToBus.set(owner, busName);
                    } catch {
                        // Player may have vanished
                    }
                }
            );
        }

        // Resolve process PID for accurate matching (crucial for Firefox PWAs)
        this._bus.call(
            DBUS_NAME,
            DBUS_PATH,
            DBUS_IFACE,
            'GetConnectionUnixProcessID',
            new GLib.Variant('(s)', [busName]),
            GLib.VariantType.new('(u)'),
            Gio.DBusCallFlags.NONE,
            2000,
            null,
            (conn, res) => {
                if (this._destroyed || !this._players.has(busName))
                    return;
                try {
                    const [pid] = conn.call_finish(res).deepUnpack();
                    player.pid = pid;
                    player.pids = readParentPids(pid);
                    this._emitChanged();
                } catch {
                    // Fallback to DesktopEntry / Identity
                }
            }
        );

        this._fetchAllProps(busName, MPRIS_IFACE);
        this._fetchAllProps(busName, MPRIS_PLAYER_IFACE);
    }

    _fetchAllProps(busName, iface) {
        this._bus.call(
            busName,
            MPRIS_PATH,
            PROPS_IFACE,
            'GetAll',
            new GLib.Variant('(s)', [iface]),
            GLib.VariantType.new('(a{sv})'),
            Gio.DBusCallFlags.NONE,
            3000,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                const player = this._players.get(busName);
                if (!player)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [propsDict] = reply.unpack();
                    this._applyProperties(player, iface, propsDict);
                    this._emitChanged();
                } catch {
                    // Some players do not implement optional properties
                }
            }
        );
    }

    _onPropertiesChanged(_conn, senderName, _path, _iface, _sig, params) {
        if (this._destroyed)
            return;
        const busName = this._ownerToBus.get(senderName);
        if (!busName)
            return;
        const player = this._players.get(busName);
        if (!player)
            return;

        const [ifaceVariant, changedProps] = params.unpack();
        const ifaceName = ifaceVariant.deepUnpack();
        if (ifaceName !== MPRIS_IFACE && ifaceName !== MPRIS_PLAYER_IFACE)
            return;

        this._applyProperties(player, ifaceName, changedProps);
        player.updatedAt = Date.now();
        this._emitChanged();
    }

    _onSeeked(_conn, senderName, _path, _iface, _sig, params) {
        if (this._destroyed)
            return;
        const busName = this._ownerToBus.get(senderName);
        if (!busName)
            return;
        const player = this._players.get(busName);
        if (!player)
            return;

        try {
            const [posUs] = params.deepUnpack();
            if (typeof posUs === 'number' && Number.isFinite(posUs) && posUs >= 0) {
                player.positionUs = posUs;
                player.positionTimestamp = GLib.get_monotonic_time();
                player.updatedAt = Date.now();
                this._emitChanged();
            }
        } catch {
            // Ignore malformed Seeked payload
        }
    }

    _applyProperties(player, ifaceName, propsVariant) {
        const dict = propsVariant.unpack();
        if (ifaceName === MPRIS_IFACE) {
            if (dict.Identity)
                player.identity = unpackVariantValue(dict.Identity) || '';
            if (dict.DesktopEntry)
                player.desktopEntry = unpackVariantValue(dict.DesktopEntry) || '';
            return;
        }

        if (dict.PlaybackStatus) {
            const nextStatus = unpackVariantValue(dict.PlaybackStatus) || 'Stopped';
            if (nextStatus !== player.playbackStatus && !dict.Position && player.positionTimestamp > 0) {
                player.positionUs = this.getEstimatedPositionUs(player);
                player.positionTimestamp = GLib.get_monotonic_time();
            }
            player.playbackStatus = nextStatus;
        }
        if (dict.CanPlay)
            player.canPlay = Boolean(unpackVariantValue(dict.CanPlay));
        if (dict.CanPause)
            player.canPause = Boolean(unpackVariantValue(dict.CanPause));
        if (dict.CanGoNext)
            player.canGoNext = Boolean(unpackVariantValue(dict.CanGoNext));
        if (dict.CanGoPrevious)
            player.canGoPrevious = Boolean(unpackVariantValue(dict.CanGoPrevious));
        if (dict.CanSeek)
            player.canSeek = Boolean(unpackVariantValue(dict.CanSeek));
        if (dict.CanControl)
            player.canControl = Boolean(unpackVariantValue(dict.CanControl));
        if (dict.Rate) {
            const rate = unpackVariantValue(dict.Rate);
            if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0)
                player.rate = rate;
        }
        if (dict.Position) {
            const pos = unpackVariantValue(dict.Position);
            if (typeof pos === 'number' && Number.isFinite(pos) && pos >= 0) {
                player.positionUs = pos;
                player.positionTimestamp = GLib.get_monotonic_time();
            }
        }
        if (dict.Volume) {
            const vol = unpackVariantValue(dict.Volume);
            if (typeof vol === 'number' && Number.isFinite(vol) && vol >= 0)
                player.volume = Math.max(0, Math.min(1, vol));
        }

        if (dict.Metadata) {
            const prevTrackId = player.trackId;
            const prevTitle = player.title;
            const meta = unpackVariantValue(dict.Metadata) || {};
            player.title = typeof meta['xesam:title'] === 'string' ? meta['xesam:title'] : '';
            const rawArtist = meta['xesam:artist'];
            if (Array.isArray(rawArtist))
                player.artist = rawArtist.filter(Boolean).join(', ');
            else if (typeof rawArtist === 'string')
                player.artist = rawArtist;
            else
                player.artist = '';
            player.artUrl = typeof meta['mpris:artUrl'] === 'string' ? meta['mpris:artUrl'] : '';

            const rawLen = meta['mpris:length'];
            player.lengthUs = (typeof rawLen === 'number' && Number.isFinite(rawLen) && rawLen > 0)
                ? rawLen
                : 0;

            const rawTrackId = meta['mpris:trackid'];
            player.trackId = (
                typeof rawTrackId === 'string' &&
                rawTrackId.startsWith('/') &&
                rawTrackId !== '/org/mpris/MediaPlayer2/TrackList/NoTrack'
            ) ? rawTrackId : '';

            if (!dict.Position && (player.trackId !== prevTrackId || player.title !== prevTitle)) {
                player.positionUs = 0;
                player.positionTimestamp = GLib.get_monotonic_time();
            }
        }
    }

    _getAppPids(app) {
        const pids = new Set();
        try {
            for (const p of app.get_pids())
                pids.add(p);
        } catch {
            // Ignore if unavailable
        }
        try {
            for (const win of app.get_windows()) {
                const wp = win.get_pid();
                if (wp > 0)
                    pids.add(wp);
            }
        } catch {
            // Ignore
        }
        return pids;
    }

    _playerMatchesAppByPid(player, app) {
        if (!player.pids || player.pids.size === 0)
            return false;
        const appPids = this._getAppPids(app);
        for (const pid of player.pids) {
            if (appPids.has(pid))
                return true;
        }
        return false;
    }

    _isPlayerClaimedByAnyRunningAppPid(player, excludeAppId) {
        const runningApps = Shell.AppSystem.get_default().get_running();
        for (const otherApp of runningApps) {
            if (otherApp.get_id() === excludeAppId)
                continue;
            if (this._playerMatchesAppByPid(player, otherApp))
                return true;
        }
        return false;
    }

    _playerMatchesAppByMetadata(player, app) {
        const appId = normalizeId(app.get_id());
        const appName = normalizeId(app.get_name());
        const desktopEntry = normalizeId(player.desktopEntry);
        const identity = normalizeId(player.identity);
        const busSuffix = normalizeId(
            player.busName.slice(MPRIS_PREFIX.length).split('.')[0]
        );

        if (desktopEntry) {
            if (appId === desktopEntry || appId.endsWith(`.${desktopEntry}`))
                return true;
        }
        if (busSuffix && busSuffix.length >= 3) {
            if (appId === busSuffix || appId.endsWith(`.${busSuffix}`))
                return true;
        }
        if (identity && appName && identity === appName)
            return true;

        return false;
    }

    _scorePlayer(player) {
        let score = 0;
        if (player.playbackStatus === 'Playing')
            score += 1000;
        else if (player.playbackStatus === 'Paused')
            score += 500;
        if (player.title)
            score += 50;
        return score;
    }

    getPlayerForApp(app) {
        if (!app || this._players.size === 0)
            return null;

        const appId = app.get_id();
        const pidMatches = [];
        const metaMatches = [];

        for (const player of this._players.values()) {
            if (!player.canControl)
                continue;
            if (this._playerMatchesAppByPid(player, app)) {
                pidMatches.push(player);
            } else if (
                this._playerMatchesAppByMetadata(player, app) &&
                !this._isPlayerClaimedByAnyRunningAppPid(player, appId)
            ) {
                metaMatches.push(player);
            }
        }

        const candidates = pidMatches.length > 0 ? pidMatches : metaMatches;
        if (candidates.length === 0)
            return null;

        candidates.sort((a, b) => {
            const diff = this._scorePlayer(b) - this._scorePlayer(a);
            return diff !== 0 ? diff : b.updatedAt - a.updatedAt;
        });

        return candidates[0];
    }

    callMethod(busName, methodName) {
        if (this._destroyed || !busName)
            return;
        this._bus.call(
            busName,
            MPRIS_PATH,
            MPRIS_PLAYER_IFACE,
            methodName,
            null,
            null,
            Gio.DBusCallFlags.NONE,
            2000,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch {
                    // Ignore if player rejected or closed
                }
            }
        );
    }

    setVolume(busName, value) {
        if (this._destroyed || !busName)
            return;
        const clamped = Math.max(0, Math.min(1, value));
        this._bus.call(
            busName,
            MPRIS_PATH,
            PROPS_IFACE,
            'Set',
            new GLib.Variant('(ssv)', [
                MPRIS_PLAYER_IFACE,
                'Volume',
                new GLib.Variant('d', clamped),
            ]),
            null,
            Gio.DBusCallFlags.NONE,
            2000,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch {
                    // Ignore if player rejects writable Volume
                }
            }
        );
    }

    getEstimatedPositionUs(player) {
        if (!player)
            return 0;
        let pos = player.positionUs || 0;
        if (player.playbackStatus === 'Playing' && player.positionTimestamp > 0) {
            const elapsedUs = Math.max(0, GLib.get_monotonic_time() - player.positionTimestamp);
            pos += elapsedUs * (player.rate || 1.0);
        }
        if (player.lengthUs > 0)
            pos = Math.min(pos, player.lengthUs);
        return Math.max(0, Math.round(pos));
    }

    fetchPosition(busName, callback) {
        if (this._destroyed || !busName)
            return;
        this._bus.call(
            busName,
            MPRIS_PATH,
            PROPS_IFACE,
            'Get',
            new GLib.Variant('(ss)', [MPRIS_PLAYER_IFACE, 'Position']),
            GLib.VariantType.new('(v)'),
            Gio.DBusCallFlags.NONE,
            2000,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                const player = this._players.get(busName);
                if (!player)
                    return;
                try {
                    const [posVariant] = conn.call_finish(res).unpack();
                    const posUs = unpackVariantValue(posVariant);
                    if (typeof posUs === 'number' && Number.isFinite(posUs) && posUs >= 0) {
                        player.positionUs = posUs;
                        player.positionTimestamp = GLib.get_monotonic_time();
                        callback?.(player);
                    }
                } catch {
                    // Ignore if player does not implement Position
                }
            }
        );
    }

    setPosition(busName, positionUs) {
        if (this._destroyed || !busName)
            return;
        const player = this._players.get(busName);
        if (!player || !player.canSeek)
            return;

        const maxUs = player.lengthUs > 0 ? player.lengthUs : positionUs;
        const targetUs = Math.max(0, Math.min(maxUs, Math.round(positionUs)));
        const currentUs = this.getEstimatedPositionUs(player);

        player.positionUs = targetUs;
        player.positionTimestamp = GLib.get_monotonic_time();

        if (player.trackId) {
            this._bus.call(
                busName,
                MPRIS_PATH,
                MPRIS_PLAYER_IFACE,
                'SetPosition',
                new GLib.Variant('(ox)', [player.trackId, targetUs]),
                null,
                Gio.DBusCallFlags.NONE,
                2000,
                null,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                    } catch {
                        // Fallback to relative Seek if SetPosition is rejected
                        this.seek(busName, targetUs - currentUs);
                    }
                }
            );
        } else {
            this.seek(busName, targetUs - currentUs);
        }
    }

    seek(busName, offsetUs) {
        if (this._destroyed || !busName)
            return;
        const delta = Math.round(offsetUs);
        if (!Number.isFinite(delta) || delta === 0)
            return;
        this._bus.call(
            busName,
            MPRIS_PATH,
            MPRIS_PLAYER_IFACE,
            'Seek',
            new GLib.Variant('(x)', [delta]),
            null,
            Gio.DBusCallFlags.NONE,
            2000,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch {
                    // Ignore if player rejects Seek
                }
            }
        );
    }
}
