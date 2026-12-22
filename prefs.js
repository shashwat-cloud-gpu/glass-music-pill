import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class GlassMusicPillPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'Glass Music Pill',
            icon_name: 'audio-x-generic-symbolic',
        });
        window.add(page);

        const lookGroup = new Adw.PreferencesGroup({
            title: 'Layout & Display',
            description: 'Customize top bar placement and width.',
        });
        page.add(lookGroup);

        const positions = ['left', 'center', 'right'];
        const posLabels = ['Left (after Activities)', 'Center (after Clock)', 'Right (before Stats)'];
        const posModel = Gtk.StringList.new(posLabels);
        const posRow = new Adw.ComboRow({
            title: 'Top bar position',
            model: posModel,
        });
        const syncPos = () => {
            const currentPos = settings.get_string('panel-position');
            posRow.selected = Math.max(0, positions.indexOf(currentPos));
        };
        syncPos();
        posRow.connect('notify::selected', () => {
            const val = positions[posRow.selected] || 'left';
            const safeIdx = val === 'right' ? 0 : 1;
            if (settings.get_string('panel-position') !== val)
                settings.set_string('panel-position', val);
            if (settings.get_int('panel-index') !== safeIdx)
                settings.set_int('panel-index', safeIdx);
        });
        const posChangedId = settings.connect('changed::panel-position', syncPos);
        lookGroup.add(posRow);

        const widthRow = new Adw.SpinRow({
            title: 'Max widget width (px)',
            adjustment: new Gtk.Adjustment({
                lower: 160,
                upper: 420,
                step_increment: 10,
                value: settings.get_int('pill-max-width'),
            }),
        });
        widthRow.connect('notify::value', () => {
            settings.set_int('pill-max-width', Math.round(widthRow.value));
        });
        const widthChangedId = settings.connect('changed::pill-max-width', () => {
            const v = settings.get_int('pill-max-width');
            if (Math.round(widthRow.value) !== v)
                widthRow.value = v;
        });
        lookGroup.add(widthRow);

        window.connect('close-request', () => {
            settings.disconnect(posChangedId);
            settings.disconnect(widthChangedId);
            return false;
        });

        const idleRow = new Adw.SwitchRow({
            title: 'Show when idle',
            subtitle: 'Keep a subtle "No Media" indicator visible when no player is open.',
        });
        settings.bind('show-when-idle', idleRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        lookGroup.add(idleRow);

        // Reset Group
        const resetGroup = new Adw.PreferencesGroup({
            title: 'Maintenance',
        });
        page.add(resetGroup);

        const resetBtn = new Gtk.Button({
            label: 'Reset',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        resetBtn.connect('clicked', () => {
            settings.reset('panel-position');
            settings.reset('panel-index');
            settings.reset('pill-max-width');
            settings.reset('show-when-idle');
        });
        const resetRow = new Adw.ActionRow({
            title: 'Reset all settings',
            subtitle: 'Restore default position, width, and visibility.',
        });
        resetRow.add_suffix(resetBtn);
        resetGroup.add(resetRow);
    }
}
