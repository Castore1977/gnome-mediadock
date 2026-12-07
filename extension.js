import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Dock} from './dock.js';
import {Intellihide} from './intellihide.js';
import {MediaPopup} from './mediaPopup.js';
import {MprisManager} from './mpris.js';

export default class MediaDockExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._startupCompleteId = 0;
        this._originalHasOverview = null;

        this._applyStartupOverviewPolicy();

        this._mpris = new MprisManager(() => {
            this._dock?.refreshMediaIndicators();
        });

        this._mediaPopup = new MediaPopup(this._mpris, () => {
            this._intellihide?.update();
        });

        this._dock = new Dock(this._settings, this._mpris, this._mediaPopup, {
            onHoverChanged: () => this._intellihide?.update(),
            onMenuStateChanged: () => this._intellihide?.update(),
            onGeometryChanged: () => this._intellihide?.update(),
        });

        this._intellihide = new Intellihide(this._dock, this._mediaPopup);
    }

    _applyStartupOverviewPolicy() {
        if (!this._settings.get_boolean('disable-overview-on-startup'))
            return;
        if (!Main.layoutManager._startingUp)
            return;

        this._originalHasOverview = Main.sessionMode.hasOverview;
        Main.sessionMode.hasOverview = false;

        this._startupCompleteId = Main.layoutManager.connect('startup-complete', () => {
            this._restoreStartupOverviewPolicy();
        });
    }

    _restoreStartupOverviewPolicy() {
        if (this._startupCompleteId) {
            Main.layoutManager.disconnect(this._startupCompleteId);
            this._startupCompleteId = 0;
        }
        if (this._originalHasOverview !== null) {
            Main.sessionMode.hasOverview = this._originalHasOverview;
            this._originalHasOverview = null;
        }
    }

    disable() {
        this._restoreStartupOverviewPolicy();

        this._intellihide?.destroy();
        this._intellihide = null;

        this._dock?.destroy();
        this._dock = null;

        this._mediaPopup?.destroy();
        this._mediaPopup = null;

        this._mpris?.destroy();
        this._mpris = null;

        this._settings = null;
    }
}
