import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class MediaDockPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;

        const page = new Adw.PreferencesPage({
            title: 'Generale',
            icon_name: 'preferences-desktop-display-symbolic',
        });

        const group = new Adw.PreferencesGroup({
            title: 'Aspetto della barra',
            description: 'Adatta la dimensione delle icone al tuo monitor.',
        });

        const adjustment = new Gtk.Adjustment({
            lower: 24,
            upper: 64,
            step_increment: 2,
            page_increment: 8,
        });

        const iconSizeRow = new Adw.SpinRow({
            title: 'Dimensione icone (px)',
            subtitle: 'Valore predefinito: 48 px',
            adjustment,
        });

        settings.bind('icon-size', iconSizeRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(iconSizeRow);
        page.add(group);

        const startupGroup = new Adw.PreferencesGroup({
            title: 'Avvio della sessione',
            description: 'Controlla cosa mostrare al login su GNOME.',
        });

        const startupRow = new Adw.SwitchRow({
            title: 'Avvia sul desktop (salta Panoramica)',
            subtitle: 'Mostra direttamente il desktop all’accesso invece della Panoramica delle attività.',
        });

        settings.bind('disable-overview-on-startup', startupRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        startupGroup.add(startupRow);
        page.add(startupGroup);

        window.add(page);
    }
}
