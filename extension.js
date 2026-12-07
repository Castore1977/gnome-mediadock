import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {Dock} from './dock.js';
import {Intellihide} from './intellihide.js';
import {MediaPopup} from './mediaPopup.js';
import {MprisManager} from './mpris.js';

export default class MediaDockExtension extends Extension {
    enable() {
        this._settings = this.getSettings();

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

    disable() {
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
