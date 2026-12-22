import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Gvc from 'gi://Gvc';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';
import Cairo from 'cairo';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const DBUS_IFACE = 'org.freedesktop.DBus';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_ROOT_IFACE = 'org.mpris.MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const CACHE_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'glass-music-pill']);

function formatTimeUs(us) {
    if (!Number.isFinite(us) || us < 0)
        return '00:00';
    const totalSec = Math.floor(us / 1_000_000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = n => String(n).padStart(2, '0');
    if (hrs > 0)
        return `${hrs}:${pad(mins)}:${pad(secs)}`;
    return `${pad(mins)}:${pad(secs)}`;
}

function escapeCssUrl(path) {
    return path.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function hashString(str) {
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, str, -1).slice(0, 24);
}

function drawRoundedRect(cr, x, y, w, h, r) {
    if (w <= 0 || h <= 0)
        return;
    const rad = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

/**
 * High-precision Cairo slider supporting a glowing seek thumb
 * as well as a crisp flat white volume bar.
 */
const GlassSlider = GObject.registerClass({
    Signals: {
        'value-changed': {param_types: [GObject.TYPE_DOUBLE]},
        'drag-end': {param_types: [GObject.TYPE_DOUBLE]},
    },
}, class GlassSlider extends St.DrawingArea {
    _init({styleClass = 'glass-slider', value = 0, glow = false} = {}) {
        super._init({
            style_class: styleClass,
            reactive: true,
            track_hover: true,
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._value = Math.max(0, Math.min(1, value));
        this._dragging = false;
        this._glow = glow;
        this._hovered = false;
        this._grab = null;

        this.connect('repaint', actor => this._onRepaint(actor));
        this.connect('notify::hover', () => {
            this._hovered = this.hover;
            this.queue_repaint();
        });
        this.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            this._startDrag(event);
            return Clutter.EVENT_STOP;
        });
        this.connect('motion-event', (_actor, event) => {
            if (!this._dragging)
                return Clutter.EVENT_PROPAGATE;
            this._updateFromEvent(event, false);
            return Clutter.EVENT_STOP;
        });
        this.connect('button-release-event', (_actor, event) => {
            if (!this._dragging)
                return Clutter.EVENT_PROPAGATE;
            this._updateFromEvent(event, true);
            this._endDrag();
            return Clutter.EVENT_STOP;
        });
        this.connect('destroy', () => this._endDrag());
    }

    get value() {
        return this._value;
    }

    get dragging() {
        return this._dragging;
    }

    setValue(v, force = false) {
        if (this._dragging && !force)
            return;
        const clamped = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
        if (Math.abs(clamped - this._value) < 0.0005 && !force)
            return;
        this._value = clamped;
        this.queue_repaint();
    }

    _onRepaint(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w <= 0 || h <= 0)
                return;

            const cy = h / 2;
            const trackH = 3.8;
            const padX = this._glow ? 2 : 0;
            const usableW = Math.max(1, w - padX * 2);
            const fillW = usableW * this._value;
            const headX = padX + fillW;

            // 1. Background track
            drawRoundedRect(cr, padX, cy - trackH / 2, usableW, trackH, trackH / 2);
            cr.setSourceRGBA(1, 1, 1, 0.22);
            cr.fill();

            if (fillW <= 0.5)
                return;

            if (this._glow) {
                // Clean crisp white progress bar with sleek glowing pill thumb
                drawRoundedRect(cr, padX, cy - trackH / 2, Math.max(trackH, fillW), trackH, trackH / 2);
                cr.setSourceRGBA(1, 1, 1, 0.94);
                cr.fill();

                const thumbW = this._dragging ? 16 : (this._hovered ? 15 : 13);
                const thumbH = this._dragging ? 7.5 : (this._hovered ? 6.8 : 5.6);
                const thumbX = Math.max(padX, Math.min(w - padX - thumbW, headX - thumbW / 2));

                // Subtle tight glow right around the pill thumb
                cr.save();
                cr.translate(thumbX + thumbW / 2, cy);
                cr.scale(thumbW * 0.9, thumbH * 1.4);
                const thumbGlow = new Cairo.RadialGradient(0, 0, 0, 0, 0, 1);
                thumbGlow.addColorStopRGBA(0.0, 1.0, 1.0, 1.0, this._dragging ? 0.55 : 0.36);
                thumbGlow.addColorStopRGBA(1.0, 1.0, 1.0, 1.0, 0.0);
                cr.setSource(thumbGlow);
                cr.arc(0, 0, 1, 0, 2 * Math.PI);
                cr.fill();
                cr.restore();

                drawRoundedRect(cr, thumbX, cy - thumbH / 2, thumbW, thumbH, thumbH / 2);
                cr.setSourceRGBA(1, 1, 1, 1.0);
                cr.fill();
            } else {
                // Crisp flat white rounded volume bar
                drawRoundedRect(cr, padX, cy - trackH / 2, Math.max(trackH, fillW), trackH, trackH / 2);
                cr.setSourceRGBA(1, 1, 1, 0.95);
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    }

    _startDrag(event) {
        this._dragging = true;
        try {
            this._grab = global.stage.grab(this);
        } catch (_e) {
            this._grab = null;
        }
        this._updateFromEvent(event, false);
        this.queue_repaint();
    }

    _endDrag() {
        if (this._grab) {
            try {
                this._grab.dismiss();
            } catch (_e) {
                // ignore
            }
            this._grab = null;
        }
        this._dragging = false;
        this.queue_repaint();
    }

    _updateFromEvent(event, isEnd) {
        const [stageX] = event.get_coords();
        const [ok, localX] = this.transform_stage_point(stageX, 0);
        if (!ok || this.width <= 0)
            return;
        const ratio = Math.max(0, Math.min(1, localX / this.width));
        this._value = ratio;
        this.queue_repaint();
        this.emit('value-changed', ratio);
        if (isEnd)
            this.emit('drag-end', ratio);
    }
});

/**
 * Main Panel Button + Pop-out Glass Card
 */
const GlassMusicIndicator = GObject.registerClass(
class GlassMusicIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'Glass Music Pill', false);

        this._ext = extension;
        this._settings = extension.getSettings();
        this._destroyed = false;

        // State
        this._players = []; // array of bus names
        this._activeBus = null;
        this._playerInfo = {
            busName: null,
            identity: '',
            desktopEntry: '',
            playbackStatus: 'Stopped',
            title: 'Not Playing',
            artist: '',
            album: '',
            artUrl: '',
            trackId: '',
            lengthUs: 0,
            positionUs: 0,
            positionTimestamp: 0,
            canPlay: false,
            canPause: false,
            canNext: false,
            canPrev: false,
            canSeek: false,
            canRaise: false,
            url: '',
        };
        this._playerSubId = 0;
        this._nameOwnerSubId = 0;
        this._pollTimerId = 0;
        this._artCache = new Map(); // url -> filePath
        this._currentArtPath = null;
        this._artRequestId = 0;
        this._outputPickerOpen = false;
        this._syncingVolume = false;
        this._cancellable = new Gio.Cancellable();
        this._soup = new Soup.Session({timeout: 12});

        // Immediately opt out of Blur My Shell's popup blur/refraction pipeline so
        // Power Mode / charging transparency switches never create boxes or flicker.
        this.menu.actor.add_style_class_name('bms-popup-blur-skip');
        this.menu.actor.add_style_class_name('glass-music-popup-shell');
        this.menu.box.add_style_class_name('bms-popup-blur-skip');
        this.menu.box.add_style_class_name('glass-music-popup-box');
        if (this.menu._boxPointer)
            this.menu._boxPointer.add_style_class_name('bms-popup-blur-skip');
        if (this.menu._boxPointer?.bin)
            this.menu._boxPointer.bin.add_style_class_name('bms-popup-blur-skip');

        // Remove ALL default GNOME Shell popup chrome, shadow, arrow & dark box behind corners
        this.add_style_class_name('glass-music-panel-button');
        this.menu.actor.set_style(
            'background-color: transparent; border: none; box-shadow: none; ' +
            '-arrow-background-color: transparent; -arrow-border-color: transparent; ' +
            '-arrow-border-width: 0px; -arrow-base: 0px; -arrow-rise: 0px; ' +
            '-arrow-border-radius: 0px; -boxpointer-gap: 4px; padding: 0px; margin: 0px;'
        );
        if (this.menu._boxPointer?.bin) {
            this.menu._boxPointer.bin.set_style(
                'background-color: transparent; border: none; box-shadow: none; padding: 0px; margin: 0px;'
            );
        }
        this.menu.box.set_style(
            'background-color: transparent; border: none; box-shadow: none; padding: 10px 32px 38px 32px; margin: 0px;'
        );
        if (this.menu._arrow)
            this.menu._arrow.hide();

        this._buildPill();
        this._buildPopupCard();
        this._setupVolumeControl();
        this._hookSignals();
        this._discoverPlayers();
    }

    _buildPill() {
        // Vertical stack: [square album art + song · artist] on top, 2px progress bar flush at bottom
        // Strictly separate rows so the progress bar can NEVER cross the image or text.
        this._pillRoot = new St.BoxLayout({
            style_class: 'glass-music-pill',
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });

        const topRow = new St.BoxLayout({
            style_class: 'glass-music-pill-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        // Crisp square rounded album art photo (18x18, border-radius 4px)
        this._pillArt = new St.Widget({
            style_class: 'glass-music-pill-art',
            width: 18,
            height: 18,
            y_align: Clutter.ActorAlign.CENTER,
            layout_manager: new Clutter.BinLayout(),
        });
        this._pillArtFallback = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 11,
            style_class: 'glass-music-pill-art-fallback',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pillArt.add_child(this._pillArtFallback);
        topRow.add_child(this._pillArt);

        const textRow = new St.BoxLayout({
            style_class: 'glass-music-pill-text',
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._pillTitle = new St.Label({
            style_class: 'glass-music-pill-title',
            text: 'No Media',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pillTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._pillTitle.clutter_text.single_line_mode = true;
        textRow.add_child(this._pillTitle);

        this._pillSep = new St.Label({
            style_class: 'glass-music-pill-sep',
            text: '·',
            y_align: Clutter.ActorAlign.CENTER,
        });
        textRow.add_child(this._pillSep);

        this._pillArtist = new St.Label({
            style_class: 'glass-music-pill-artist',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pillArtist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._pillArtist.clutter_text.single_line_mode = true;
        textRow.add_child(this._pillArtist);

        topRow.add_child(textRow);
        this._pillRoot.add_child(topRow);

        // Thin 2px progress bar flush along the bottom edge of the whole box
        this._pillProgressWrap = new St.Widget({
            style_class: 'glass-music-pill-progress-wrap',
            height: 2,
            x_expand: true,
        });
        this._pillProgressFill = new St.Widget({
            style_class: 'glass-music-pill-progress-fill',
            height: 2,
            x: 0,
            y: 0,
        });
        this._pillProgressWrap.add_child(this._pillProgressFill);
        this._pillProgressWrap.connect('notify::allocation', () => {
            if (!this._destroyed)
                this._updatePillProgress();
        });
        this._pillRoot.add_child(this._pillProgressWrap);

        this._applyPillWidth();
        this.add_child(this._pillRoot);
    }

    _applyPillWidth() {
        const maxW = this._settings.get_int('pill-max-width');
        if (this._pillTitle)
            this._pillTitle.set_style(`max-width: ${Math.max(60, Math.round(maxW * 0.44))}px;`);
        if (this._pillArtist)
            this._pillArtist.set_style(`max-width: ${Math.max(40, Math.round(maxW * 0.30))}px;`);
    }

    _loadSvgIcon(filename, fallbackName, size) {
        const iconPath = GLib.build_filenamev([this._ext.path, 'icons', filename]);
        const icon = new St.Icon({icon_size: size});
        if (GLib.file_test(iconPath, GLib.FileTest.EXISTS))
            icon.gicon = Gio.icon_new_for_string(iconPath);
        else
            icon.icon_name = fallbackName;
        return icon;
    }

    _buildPopupCard() {
        this._cardItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'glass-music-menu-item bms-popup-blur-skip',
        });
        this._cardItem.set_style(
            'background-color: transparent; border: none; box-shadow: none; padding: 0px; margin: 0px;'
        );

        // Fixed-position card so hero album art is ALWAYS pinned flush to top (0, 0)
        // No clip_to_allocation so the soft rounded drop shadow is never clipped into a rectangle
        this._cardOuter = new St.Widget({
            style_class: 'glass-music-card bms-popup-blur-skip',
            layout_manager: new Clutter.FixedLayout(),
            pivot_point: new Graphene.Point({x: 0.5, y: 0.0}),
        });

        const CARD_W = 340;
        const ART_H = 290;

        // Layer 1: Hero album art pinned to (0, 0), full-bleed top edge
        this._cardArtBg = new St.Widget({
            style_class: 'glass-music-card-art-bg',
            x: 0,
            y: 0,
            width: CARD_W,
            height: ART_H,
        });
        this._cardOuter.add_child(this._cardArtBg);

        // Layer 2: Multi-step dark fade scrim melting art seamlessly into #17181b
        this._cardScrimTop = new St.Widget({
            style_class: 'glass-music-card-scrim-top',
            x: 0,
            y: 110,
            width: CARD_W,
            height: ART_H - 110,
        });
        this._cardOuter.add_child(this._cardScrimTop);

        this._cardScrimBottom = new St.Widget({
            style_class: 'glass-music-card-scrim-bottom',
            x: 0,
            y: ART_H - 110,
            width: CARD_W,
            height: 112,
        });
        this._cardOuter.add_child(this._cardScrimBottom);

        // Subtle cool bottom rim glow
        this._cardBottomGlow = new St.Widget({
            style_class: 'glass-music-card-bottom-glow',
            x: 0,
            y: ART_H,
            width: CARD_W,
            height: 280,
        });
        this._cardOuter.add_child(this._cardBottomGlow);

        // Layer 3: Interactive foreground column pinned to (0, 0)
        this._cardContent = new St.BoxLayout({
            style_class: 'glass-music-card-content',
            orientation: Clutter.Orientation.VERTICAL,
            x: 0,
            y: 0,
            width: CARD_W,
        });

        // Top row: floating player badge on top-right
        const topRow = new St.BoxLayout({
            style_class: 'glass-music-card-top-row',
            x_expand: true,
        });
        topRow.add_child(new St.Widget({x_expand: true}));

        this._appBadgeBtn = new St.Button({
            style_class: 'glass-music-app-badge',
            reactive: true,
            track_hover: true,
            can_focus: true,
            accessible_name: 'Open media player',
        });
        this._appBadgeIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 24,
        });
        this._appBadgeBtn.set_child(this._appBadgeIcon);
        this._appBadgeBtn.connect('clicked', () => {
            this._callPlayerMethod(MPRIS_ROOT_IFACE, 'Raise');
            this.menu.close();
        });
        topRow.add_child(this._appBadgeBtn);
        this._cardContent.add_child(topRow);

        // Lets the album art breathe cleanly before the centered title
        const heroSpacer = new St.Widget({
            style_class: 'glass-music-hero-spacer',
            x_expand: true,
        });
        this._cardContent.add_child(heroSpacer);

        // Centered Song Title & Artist
        this._cardTitle = new St.Label({
            style_class: 'glass-music-card-title',
            text: 'Not Playing',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._cardTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._cardTitle.clutter_text.single_line_mode = true;
        this._cardContent.add_child(this._cardTitle);

        this._cardArtist = new St.Label({
            style_class: 'glass-music-card-artist',
            text: 'Start playing music to control it here',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._cardArtist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._cardArtist.clutter_text.single_line_mode = true;
        this._cardContent.add_child(this._cardArtist);

        // Seekable progress bar + elapsed / total timestamps
        const seekWrap = new St.BoxLayout({
            style_class: 'glass-music-seek-wrap',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        this._seekSlider = new GlassSlider({
            styleClass: 'glass-seek-slider',
            value: 0,
            glow: true,
        });
        this._seekSlider.connect('value-changed', (_s, ratio) => {
            if (this._playerInfo.lengthUs > 0) {
                const pos = Math.round(ratio * this._playerInfo.lengthUs);
                this._elapsedLabel.text = formatTimeUs(pos);
            }
        });
        this._seekSlider.connect('drag-end', (_s, ratio) => {
            this._seekToRatio(ratio);
        });
        seekWrap.add_child(this._seekSlider);

        const timeRow = new St.BoxLayout({
            style_class: 'glass-music-time-row',
            x_expand: true,
        });
        this._elapsedLabel = new St.Label({
            style_class: 'glass-music-time-label',
            text: '00:00',
        });
        timeRow.add_child(this._elapsedLabel);
        timeRow.add_child(new St.Widget({x_expand: true}));
        this._durationLabel = new St.Label({
            style_class: 'glass-music-time-label',
            text: '00:00',
        });
        timeRow.add_child(this._durationLabel);
        seekWrap.add_child(timeRow);
        this._cardContent.add_child(seekWrap);

        // Transport controls row: (+)  |<  ||  >|
        const controlsRow = new St.BoxLayout({
            style_class: 'glass-music-controls-row',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._actionBtn = new St.Button({
            style_class: 'glass-music-ctrl-btn glass-music-ctrl-plus',
            reactive: true,
            track_hover: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Switch player or open track',
            child: this._loadSvgIcon('plus.svg', 'list-add-symbolic', 28),
        });
        this._actionBtn.connect('clicked', () => this._handleActionButton());
        controlsRow.add_child(this._actionBtn);

        this._prevBtn = new St.Button({
            style_class: 'glass-music-ctrl-btn',
            reactive: true,
            track_hover: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Previous track',
            child: this._loadSvgIcon('prev.svg', 'media-skip-backward-symbolic', 22),
        });
        this._prevBtn.connect('clicked', () => this._callPlayerMethod(MPRIS_PLAYER_IFACE, 'Previous'));
        controlsRow.add_child(this._prevBtn);

        this._playPauseBtn = new St.Button({
            style_class: 'glass-music-ctrl-btn glass-music-ctrl-play',
            reactive: true,
            track_hover: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Play or pause',
            child: this._loadSvgIcon('play.svg', 'media-playback-start-symbolic', 28),
        });
        this._playPauseIcon = this._playPauseBtn.get_child();
        this._playPauseBtn.connect('clicked', () => this._callPlayerMethod(MPRIS_PLAYER_IFACE, 'PlayPause'));
        controlsRow.add_child(this._playPauseBtn);

        this._nextBtn = new St.Button({
            style_class: 'glass-music-ctrl-btn',
            reactive: true,
            track_hover: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Next track',
            child: this._loadSvgIcon('next.svg', 'media-skip-forward-symbolic', 22),
        });
        this._nextBtn.connect('clicked', () => this._callPlayerMethod(MPRIS_PLAYER_IFACE, 'Next'));
        controlsRow.add_child(this._nextBtn);

        // Balance spacer matching the '+' button so Play/Pause sits optically centered
        controlsRow.add_child(new St.Widget({width: 34, height: 1}));

        this._cardContent.add_child(controlsRow);

        // Volume slider row
        const volRow = new St.BoxLayout({
            style_class: 'glass-music-vol-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._volLowBtn = new St.Button({
            style_class: 'glass-music-vol-icon-btn',
            reactive: true,
            track_hover: true,
            accessible_name: 'Mute or decrease volume',
            child: this._loadSvgIcon('vol-low.svg', 'audio-volume-low-symbolic', 20),
        });
        this._volLowBtn.connect('clicked', () => this._toggleMute());
        volRow.add_child(this._volLowBtn);

        this._volumeSlider = new GlassSlider({
            styleClass: 'glass-vol-slider',
            value: 0.5,
            glow: false,
        });
        this._volumeSlider.connect('value-changed', (_s, ratio) => {
            if (!this._syncingVolume)
                this._setSystemVolume(ratio);
        });
        volRow.add_child(this._volumeSlider);

        this._volHighBtn = new St.Button({
            style_class: 'glass-music-vol-icon-btn',
            reactive: true,
            track_hover: true,
            accessible_name: 'Increase volume',
            child: this._loadSvgIcon('vol-high.svg', 'audio-volume-high-symbolic', 20),
        });
        this._volHighBtn.connect('clicked', () => {
            const next = Math.min(1, this._volumeSlider.value + 0.08);
            this._volumeSlider.setValue(next, true);
            this._setSystemVolume(next);
        });
        volRow.add_child(this._volHighBtn);

        this._cardContent.add_child(volRow);

        // Bottom "Media output" pill button
        const outputBtnWrap = new St.BoxLayout({
            style_class: 'glass-music-output-wrap',
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._outputBtn = new St.Button({
            style_class: 'glass-music-output-pill',
            reactive: true,
            track_hover: true,
            can_focus: true,
            accessible_name: 'Select audio output device',
        });
        const outputBtnContent = new St.BoxLayout({
            style_class: 'glass-music-output-pill-inner',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const outputIcon = this._loadSvgIcon('media-output.svg', 'audio-card-symbolic', 18);
        outputIcon.add_style_class_name('glass-music-output-icon');
        outputBtnContent.add_child(outputIcon);

        this._outputBtnLabel = new St.Label({
            style_class: 'glass-music-output-label',
            text: 'Media output',
            y_align: Clutter.ActorAlign.CENTER,
        });
        outputBtnContent.add_child(this._outputBtnLabel);
        this._outputBtn.set_child(outputBtnContent);
        this._outputBtn.connect('clicked', () => this._toggleOutputPicker());
        outputBtnWrap.add_child(this._outputBtn);
        this._cardContent.add_child(outputBtnWrap);

        // Expandable inline audio output device list
        this._outputListBox = new St.BoxLayout({
            style_class: 'glass-music-output-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
        });
        this._cardContent.add_child(this._outputListBox);

        this._cardOuter.add_child(this._cardContent);
        this._cardItem.add_child(this._cardOuter);
        this.menu.addMenuItem(this._cardItem);

        // Keep card outer height synced to foreground content height
        this._cardContent.connect('notify::height', () => {
            if (!this._destroyed && this._cardContent.height > 0) {
                const h = Math.round(this._cardContent.height);
                this._cardOuter.set_size(CARD_W, h);
                this._cardBottomGlow.set_size(CARD_W, Math.max(0, h - ART_H));
            }
        });

        // Override popup open/close to run our slick pop-out rectangle animation
        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (this._destroyed)
                return;
            if (isOpen) {
                this._syncVolumeFromMixer();
                this._refreshActivePlayerMetadata();
                if (this._cardContent.height > 0) {
                    const h = Math.round(this._cardContent.height);
                    this._cardOuter.set_size(CARD_W, h);
                    this._cardBottomGlow.set_size(CARD_W, Math.max(0, h - ART_H));
                }
                this._playOpenAnimation();
            } else {
                this._collapseOutputPicker(true);
            }
        });
    }

    _playOpenAnimation() {
        this._cardOuter.remove_all_transitions();
        this._cardOuter.opacity = 0;
        this._cardOuter.scale_x = 0.84;
        this._cardOuter.scale_y = 0.70;
        this._cardOuter.translation_y = -18;

        this._cardOuter.ease({
            opacity: 255,
            scale_x: 1.0,
            scale_y: 1.0,
            translation_y: 0,
            duration: 340,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
    }

    _hookSignals() {
        // Scroll on pill changes volume; middle-click toggles play/pause
        this.connect('scroll-event', (_actor, event) => {
            const dir = event.get_scroll_direction();
            let delta = 0;
            if (dir === Clutter.ScrollDirection.UP)
                delta = 0.05;
            else if (dir === Clutter.ScrollDirection.DOWN)
                delta = -0.05;
            if (delta !== 0) {
                const next = Math.max(0, Math.min(1, this._volumeSlider.value + delta));
                this._volumeSlider.setValue(next, true);
                this._setSystemVolume(next);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === Clutter.BUTTON_MIDDLE) {
                this._callPlayerMethod(MPRIS_PLAYER_IFACE, 'PlayPause');
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Watch D-Bus NameOwnerChanged for MPRIS players launching/closing
        this._nameOwnerSubId = Gio.DBus.session.signal_subscribe(
            DBUS_NAME,
            DBUS_IFACE,
            'NameOwnerChanged',
            DBUS_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                if (this._destroyed)
                    return;
                const [name, oldOwner, newOwner] = params.deep_unpack();
                if (!name.startsWith(MPRIS_PREFIX))
                    return;
                if (newOwner && !oldOwner) {
                    if (!this._players.includes(name))
                        this._players.push(name);
                    if (!this._activeBus || this._playerInfo.playbackStatus !== 'Playing')
                        this._selectPlayer(name);
                } else if (!newOwner && oldOwner) {
                    this._players = this._players.filter(p => p !== name);
                    if (this._activeBus === name) {
                        this._activeBus = null;
                        this._clearPlayerSub();
                        if (this._players.length > 0)
                            this._selectBestPlayer();
                        else
                            this._resetPlayerInfo();
                    }
                }
                this._updateVisibility();
            }
        );

        // React to settings changes live
        this._settingsChangedIds = [
            this._settings.connect('changed::show-when-idle', () => this._updateVisibility()),
            this._settings.connect('changed::pill-max-width', () => this._applyPillWidth()),
        ];
    }

    /* ==================== AUDIO / VOLUME / MEDIA OUTPUT ==================== */

    _setupVolumeControl() {
        this._mixer = new Gvc.MixerControl({name: 'Glass Music Pill'});
        this._mixerSignals = [
            this._mixer.connect('state-changed', (_m, state) => {
                if (state === Gvc.MixerControlState.READY)
                    this._syncVolumeFromMixer();
            }),
            this._mixer.connect('default-sink-changed', () => {
                this._syncVolumeFromMixer();
                if (this._outputPickerOpen)
                    this._populateOutputPicker();
            }),
            this._mixer.connect('stream-added', () => {
                if (this._outputPickerOpen)
                    this._populateOutputPicker();
            }),
            this._mixer.connect('stream-removed', () => {
                if (this._outputPickerOpen)
                    this._populateOutputPicker();
            }),
        ];
        this._sinkNotifyId = 0;
        this._trackedSink = null;
        this._mixer.open();
    }

    _syncVolumeFromMixer() {
        if (!this._mixer)
            return;
        const sink = this._mixer.get_default_sink();
        if (this._trackedSink !== sink) {
            if (this._trackedSink && this._sinkNotifyId) {
                try {
                    this._trackedSink.disconnect(this._sinkNotifyId);
                } catch (_e) {
                    // ignore
                }
                this._sinkNotifyId = 0;
            }
            this._trackedSink = sink;
            if (sink) {
                this._sinkNotifyId = sink.connect('notify::volume', () => {
                    this._updateVolumeUi(sink);
                });
            }
        }
        if (sink)
            this._updateVolumeUi(sink);
    }

    _updateVolumeUi(sink) {
        const max = this._mixer.get_vol_max_norm();
        if (max <= 0)
            return;
        const ratio = sink.is_muted ? 0 : Math.max(0, Math.min(1, sink.volume / max));
        this._syncingVolume = true;
        this._volumeSlider.setValue(ratio);
        this._syncingVolume = false;
    }

    _setSystemVolume(ratio) {
        const sink = this._mixer?.get_default_sink();
        if (!sink)
            return;
        const max = this._mixer.get_vol_max_norm();
        const target = Math.round(Math.max(0, Math.min(1, ratio)) * max);
        if (sink.is_muted && target > 0)
            sink.change_is_muted(false);
        sink.volume = target;
        sink.push_volume();
    }

    _toggleMute() {
        const sink = this._mixer?.get_default_sink();
        if (!sink)
            return;
        sink.change_is_muted(!sink.is_muted);
        this._updateVolumeUi(sink);
    }

    _toggleOutputPicker() {
        if (this._outputPickerOpen) {
            this._collapseOutputPicker(false);
        } else {
            this._outputPickerOpen = true;
            this._populateOutputPicker();
            this._outputListBox.opacity = 0;
            this._outputListBox.visible = true;
            this._outputListBox.ease({
                opacity: 255,
                duration: 200,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            this._outputBtn.add_style_pseudo_class('checked');
        }
    }

    _collapseOutputPicker(instant) {
        this._outputPickerOpen = false;
        this._outputBtn?.remove_style_pseudo_class('checked');
        if (!this._outputListBox)
            return;
        if (instant) {
            this._outputListBox.visible = false;
            return;
        }
        this._outputListBox.ease({
            opacity: 0,
            duration: 140,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (!this._destroyed && !this._outputPickerOpen && this._outputListBox)
                    this._outputListBox.visible = false;
            },
        });
    }

    _populateOutputPicker() {
        this._outputListBox.destroy_all_children();
        if (!this._mixer)
            return;

        const defaultSink = this._mixer.get_default_sink();
        const sinks = this._mixer.get_sinks() || [];

        if (sinks.length === 0) {
            this._outputListBox.add_child(new St.Label({
                style_class: 'glass-music-output-empty',
                text: 'No audio outputs available',
            }));
            return;
        }

        for (const sink of sinks) {
            const isActive = defaultSink && sink.get_id() === defaultSink.get_id();
            const rowBtn = new St.Button({
                style_class: isActive
                    ? 'glass-music-output-item glass-music-output-item-active'
                    : 'glass-music-output-item',
                reactive: true,
                track_hover: true,
                x_expand: true,
            });

            const row = new St.BoxLayout({
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const iconName = this._guessSinkIcon(sink);
            row.add_child(new St.Icon({
                icon_name: iconName,
                icon_size: 16,
                style_class: 'glass-music-output-item-icon',
            }));

            const label = new St.Label({
                text: sink.get_description() || sink.get_name() || 'Audio Device',
                style_class: 'glass-music-output-item-label',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(label);

            if (isActive) {
                row.add_child(new St.Icon({
                    icon_name: 'object-select-symbolic',
                    icon_size: 15,
                    style_class: 'glass-music-output-check',
                }));
            }

            rowBtn.set_child(row);
            rowBtn.connect('clicked', () => {
                try {
                    this._mixer.set_default_sink(sink);
                } catch (_e) {
                    // ignore
                }
                this._syncVolumeFromMixer();
                this._populateOutputPicker();
            });
            this._outputListBox.add_child(rowBtn);
        }
    }

    _guessSinkIcon(sink) {
        const name = `${sink.get_name() || ''} ${sink.get_description() || ''}`.toLowerCase();
        if (name.includes('bluez') || name.includes('bluetooth') || name.includes('headphone') || name.includes('airpod') || name.includes('buds') || name.includes('headset'))
            return 'audio-headphones-symbolic';
        if (name.includes('hdmi') || name.includes('display'))
            return 'video-display-symbolic';
        return 'audio-speakers-symbolic';
    }

    _setPanelVisible(show) {
        this.visible = show;
        if (this.container)
            this.container.visible = show;
    }

    /* ==================== MPRIS DISCOVERY & CONTROL ==================== */

    _discoverPlayers() {
        Gio.DBus.session.call(
            DBUS_NAME,
            DBUS_PATH,
            DBUS_IFACE,
            'ListNames',
            null,
            GLib.VariantType.new('(as)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed || this._cancellable?.is_cancelled())
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [names] = reply.deep_unpack();
                    this._players = names.filter(n => n.startsWith(MPRIS_PREFIX));
                    if (this._players.length === 0) {
                        this._resetPlayerInfo();
                        this._updateVisibility();
                    } else if (!this._activeBus || !this._players.includes(this._activeBus)) {
                        this._selectBestPlayer();
                    } else {
                        this._refreshActivePlayerMetadata();
                    }
                } catch (_e) {
                    // ignore
                }
            }
        );
    }

    _selectBestPlayer() {
        if (this._players.length === 0) {
            this._resetPlayerInfo();
            this._updateVisibility();
            return;
        }

        // Check PlaybackStatus of all players so a Playing player always wins
        let pending = this._players.length;
        let playingBus = null;
        let spotifyBus = this._players.find(b => b.includes('spotify')) || null;

        for (const bus of this._players) {
            Gio.DBus.session.call(
                bus,
                MPRIS_PATH,
                PROPS_IFACE,
                'Get',
                new GLib.Variant('(ss)', [MPRIS_PLAYER_IFACE, 'PlaybackStatus']),
                GLib.VariantType.new('(v)'),
                Gio.DBusCallFlags.NONE,
                -1,
                this._cancellable,
                (conn, res) => {
                    if (this._destroyed || this._cancellable?.is_cancelled())
                        return;
                    try {
                        const [val] = conn.call_finish(res).deep_unpack();
                        const status = val.deep_unpack();
                        if (status === 'Playing' && !playingBus)
                            playingBus = bus;
                    } catch (_e) {
                        // ignore
                    }
                    pending--;
                    if (pending === 0) {
                        const target = playingBus || spotifyBus || this._players[0];
                        this._selectPlayer(target);
                    }
                }
            );
        }
    }

    _selectPlayer(busName) {
        if (!busName)
            return;
        this._clearPlayerSub();
        this._activeBus = busName;
        this._playerInfo.busName = busName;

        // Subscribe to PropertiesChanged on this player for instant track/status updates
        this._playerSubId = Gio.DBus.session.signal_subscribe(
            busName,
            PROPS_IFACE,
            'PropertiesChanged',
            MPRIS_PATH,
            MPRIS_PLAYER_IFACE,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                if (this._destroyed)
                    return;
                const [_ifname, changed] = params.deep_unpack();
                if (changed)
                    this._applyPlayerProps(changed);
            }
        );

        // Fetch identity & desktop entry from root interface
        Gio.DBus.session.call(
            busName,
            MPRIS_PATH,
            PROPS_IFACE,
            'GetAll',
            new GLib.Variant('(s)', [MPRIS_ROOT_IFACE]),
            GLib.VariantType.new('(a{sv})'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed || this._cancellable?.is_cancelled() || this._activeBus !== busName)
                    return;
                try {
                    const [props] = conn.call_finish(res).deep_unpack();
                    if (props.Identity)
                        this._playerInfo.identity = props.Identity.deep_unpack();
                    if (props.DesktopEntry)
                        this._playerInfo.desktopEntry = props.DesktopEntry.deep_unpack();
                    if (props.CanRaise)
                        this._playerInfo.canRaise = Boolean(props.CanRaise.deep_unpack());
                    this._updateAppBadge();
                } catch (_e) {
                    this._updateAppBadge();
                }
            }
        );

        this._refreshActivePlayerMetadata();
    }

    _refreshActivePlayerMetadata() {
        const busName = this._activeBus;
        if (!busName)
            return;

        Gio.DBus.session.call(
            busName,
            MPRIS_PATH,
            PROPS_IFACE,
            'GetAll',
            new GLib.Variant('(s)', [MPRIS_PLAYER_IFACE]),
            GLib.VariantType.new('(a{sv})'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed || this._cancellable?.is_cancelled() || this._activeBus !== busName)
                    return;
                try {
                    const [props] = conn.call_finish(res).deep_unpack();
                    this._applyPlayerProps(props);
                } catch (_e) {
                    // ignore
                }
            }
        );
    }

    _applyPlayerProps(props) {
        if (props.PlaybackStatus)
            this._playerInfo.playbackStatus = props.PlaybackStatus.deep_unpack();
        if (props.CanPlay)
            this._playerInfo.canPlay = Boolean(props.CanPlay.deep_unpack());
        if (props.CanPause)
            this._playerInfo.canPause = Boolean(props.CanPause.deep_unpack());
        if (props.CanGoNext)
            this._playerInfo.canNext = Boolean(props.CanGoNext.deep_unpack());
        if (props.CanGoPrevious)
            this._playerInfo.canPrev = Boolean(props.CanGoPrevious.deep_unpack());
        if (props.CanSeek)
            this._playerInfo.canSeek = Boolean(props.CanSeek.deep_unpack());

        if (props.Position !== undefined) {
            this._playerInfo.positionUs = Number(props.Position.deep_unpack());
            this._playerInfo.positionTimestamp = GLib.get_monotonic_time();
        }

        if (props.Metadata) {
            const meta = props.Metadata.deep_unpack();
            const getStr = key => {
                if (!meta[key])
                    return '';
                const v = meta[key].deep_unpack();
                if (Array.isArray(v))
                    return v.join(', ');
                return String(v || '');
            };

            const newTitle = getStr('xesam:title') || 'Unknown Track';
            const newArtist = getStr('xesam:artist') || getStr('xesam:albumArtist') || '';
            const newAlbum = getStr('xesam:album') || '';
            const newArtUrl = getStr('mpris:artUrl') || '';
            const newTrackId = getStr('mpris:trackid') || '';
            const newUrl = getStr('xesam:url') || '';
            const newLength = meta['mpris:length'] ? Number(meta['mpris:length'].deep_unpack()) : 0;

            const artChanged = newArtUrl !== this._playerInfo.artUrl;
            const trackChanged = newTrackId !== this._playerInfo.trackId || newTitle !== this._playerInfo.title;

            this._playerInfo.title = newTitle;
            this._playerInfo.artist = newArtist;
            this._playerInfo.album = newAlbum;
            this._playerInfo.artUrl = newArtUrl;
            this._playerInfo.trackId = newTrackId;
            this._playerInfo.url = newUrl;
            this._playerInfo.lengthUs = newLength;

            if (trackChanged) {
                this._playerInfo.positionTimestamp = GLib.get_monotonic_time();
                this._pollPositionOnce();
            }
            if (artChanged)
                this._loadAlbumArt(newArtUrl);
        }

        this._renderUI();
        this._updateVisibility();
        this._ensurePollTimer();
    }

    _pollPositionOnce() {
        const busName = this._activeBus;
        if (!busName)
            return;

        Gio.DBus.session.call(
            busName,
            MPRIS_PATH,
            PROPS_IFACE,
            'Get',
            new GLib.Variant('(ss)', [MPRIS_PLAYER_IFACE, 'Position']),
            GLib.VariantType.new('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed || this._cancellable?.is_cancelled() || this._activeBus !== busName)
                    return;
                try {
                    const [variant] = conn.call_finish(res).deep_unpack();
                    this._playerInfo.positionUs = Number(variant.deep_unpack());
                    this._playerInfo.positionTimestamp = GLib.get_monotonic_time();
                    this._updateProgressUI();
                } catch (_e) {
                    // ignore
                }
            }
        );
    }

    _getInterpolatedPositionUs() {
        let pos = this._playerInfo.positionUs || 0;
        if (this._playerInfo.playbackStatus === 'Playing' && this._playerInfo.positionTimestamp > 0) {
            const elapsed = GLib.get_monotonic_time() - this._playerInfo.positionTimestamp;
            pos += Math.max(0, elapsed);
        }
        if (this._playerInfo.lengthUs > 0)
            pos = Math.min(pos, this._playerInfo.lengthUs);
        return Math.max(0, pos);
    }

    _ensurePollTimer() {
        if (this._playerInfo.playbackStatus !== 'Playing') {
            this._stopPollTimer();
            return;
        }
        if (this._pollTimerId)
            return;
        let ticks = 0;
        this._pollTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            if (this._destroyed || this._playerInfo.playbackStatus !== 'Playing') {
                this._pollTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._updateProgressUI();
            ticks++;
            // Re-sync true position from D-Bus every 4 seconds to prevent drift
            if (ticks % 8 === 0)
                this._pollPositionOnce();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPollTimer() {
        if (this._pollTimerId) {
            GLib.Source.remove(this._pollTimerId);
            this._pollTimerId = 0;
        }
    }

    _callPlayerMethod(iface, method, params = null) {
        if (!this._activeBus || this._destroyed)
            return;
        Gio.DBus.session.call(
            this._activeBus,
            MPRIS_PATH,
            iface,
            method,
            params,
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            null
        );
    }

    _seekToRatio(ratio) {
        if (!this._activeBus || this._playerInfo.lengthUs <= 0)
            return;
        const prevPosUs = this._playerInfo.positionUs || 0;
        const targetUs = Math.round(Math.max(0, Math.min(1, ratio)) * this._playerInfo.lengthUs);
        this._playerInfo.positionUs = targetUs;
        this._playerInfo.positionTimestamp = GLib.get_monotonic_time();
        this._updateProgressUI();

        if (this._playerInfo.trackId) {
            this._callPlayerMethod(
                MPRIS_PLAYER_IFACE,
                'SetPosition',
                new GLib.Variant('(ox)', [this._playerInfo.trackId, targetUs])
            );
        } else {
            const delta = targetUs - prevPosUs;
            this._callPlayerMethod(
                MPRIS_PLAYER_IFACE,
                'Seek',
                new GLib.Variant('(x)', [delta])
            );
        }
    }

    _handleActionButton() {
        // If multiple players are running, cycle to the next player!
        if (this._players.length > 1) {
            const idx = this._players.indexOf(this._activeBus);
            const next = this._players[(idx + 1) % this._players.length];
            this._selectPlayer(next);
            return;
        }
        // Otherwise open the track URL or raise the player window
        if (this._playerInfo.canRaise) {
            this._callPlayerMethod(MPRIS_ROOT_IFACE, 'Raise');
            this.menu.close();
        } else if (this._playerInfo.url) {
            try {
                Gio.AppInfo.launch_default_for_uri(this._playerInfo.url, null);
            } catch (_e) {
                // ignore
            }
        }
    }

    /* ==================== ALBUM ART LOADING ==================== */

    _loadAlbumArt(artUrl) {
        const reqId = ++this._artRequestId;
        if (!artUrl) {
            this._currentArtPath = null;
            this._applyAlbumArt(null);
            return;
        }

        if (artUrl.startsWith('file://')) {
            try {
                const path = GLib.filename_from_uri(artUrl)[0];
                this._currentArtPath = path;
                this._applyAlbumArt(path);
            } catch (_e) {
                this._currentArtPath = null;
                this._applyAlbumArt(null);
            }
            return;
        }

        if (!artUrl.startsWith('http://') && !artUrl.startsWith('https://')) {
            this._currentArtPath = null;
            this._applyAlbumArt(null);
            return;
        }

        if (this._artCache.has(artUrl)) {
            const cached = this._artCache.get(artUrl);
            if (GLib.file_test(cached, GLib.FileTest.EXISTS)) {
                this._currentArtPath = cached;
                this._applyAlbumArt(cached);
                return;
            }
        }

        const fileName = `${hashString(artUrl)}.img`;
        const destPath = GLib.build_filenamev([CACHE_DIR, fileName]);
        if (GLib.file_test(destPath, GLib.FileTest.EXISTS)) {
            this._artCache.set(artUrl, destPath);
            this._currentArtPath = destPath;
            this._applyAlbumArt(destPath);
            return;
        }

        // Download asynchronously with Soup 3
        try {
            const msg = Soup.Message.new('GET', artUrl);
            if (!msg || !this._soup)
                return;
            this._soup.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
                if (this._destroyed || this._cancellable?.is_cancelled() || reqId !== this._artRequestId)
                    return;
                try {
                    const bytes = session.send_and_read_finish(res);
                    if (msg.get_status() !== Soup.Status.OK || !bytes || bytes.get_size() === 0)
                        return;
                    try {
                        GLib.mkdir_with_parents(CACHE_DIR, 0o755);
                    } catch (_dirErr) {
                        // ignore if already exists
                    }
                    const destFile = Gio.File.new_for_path(destPath);
                    destFile.replace_contents_bytes_async(
                        bytes,
                        null,
                        false,
                        Gio.FileCreateFlags.REPLACE_DESTINATION,
                        this._cancellable,
                        (file, writeRes) => {
                            if (this._destroyed || this._cancellable?.is_cancelled() || reqId !== this._artRequestId)
                                return;
                            try {
                                file.replace_contents_finish(writeRes);
                                this._artCache.set(artUrl, destPath);
                                this._currentArtPath = destPath;
                                this._applyAlbumArt(destPath);
                            } catch (_writeErr) {
                                // ignore write error
                            }
                        }
                    );
                } catch (_e) {
                    // ignore download error
                }
            });
        } catch (_e) {
            // ignore
        }
    }

    _applyAlbumArt(filePath) {
        if (this._destroyed || !this._pillArt || !this._cardArtBg)
            return;
        if (filePath && GLib.file_test(filePath, GLib.FileTest.EXISTS)) {
            const escaped = escapeCssUrl(filePath);
            this._pillArtFallback.visible = false;
            this._pillArt.set_style(
                `background-image: url("file://${escaped}"); background-size: cover; background-position: center; background-repeat: no-repeat;`
            );
            this._cardArtBg.set_style(
                `background-image: url("file://${escaped}"); background-size: cover; background-position: center; background-repeat: no-repeat;`
            );
        } else {
            this._pillArt.set_style(null);
            this._pillArtFallback.visible = true;
            this._cardArtBg.set_style(null);
        }
    }

    /* ==================== UI RENDERING ==================== */

    _updateAppBadge() {
        const id = `${this._activeBus || ''} ${this._playerInfo.identity} ${this._playerInfo.desktopEntry}`.toLowerCase();
        if (id.includes('spotify')) {
            const svgPath = GLib.build_filenamev([this._ext.path, 'icons', 'spotify.svg']);
            this._appBadgeBtn.add_style_class_name('glass-music-app-badge-spotify');
            if (GLib.file_test(svgPath, GLib.FileTest.EXISTS)) {
                this._appBadgeIcon.gicon = Gio.icon_new_for_string(svgPath);
                this._appBadgeIcon.icon_size = 28;
            } else {
                this._appBadgeIcon.gicon = null;
                this._appBadgeIcon.icon_name = 'audio-x-generic-symbolic';
                this._appBadgeIcon.icon_size = 20;
            }
        } else {
            this._appBadgeBtn.remove_style_class_name('glass-music-app-badge-spotify');
            this._appBadgeIcon.gicon = null;
            this._appBadgeIcon.icon_size = 18;
            if (id.includes('brave'))
                this._appBadgeIcon.icon_name = 'brave-browser';
            else if (id.includes('chrome') || id.includes('chromium'))
                this._appBadgeIcon.icon_name = 'google-chrome';
            else if (id.includes('firefox'))
                this._appBadgeIcon.icon_name = 'firefox';
            else if (id.includes('vlc'))
                this._appBadgeIcon.icon_name = 'vlc';
            else
                this._appBadgeIcon.icon_name = 'audio-x-generic-symbolic';
        }
    }

    _renderUI() {
        const hasTrack = Boolean(this._activeBus && this._playerInfo.title && this._playerInfo.title !== 'Not Playing');
        const isPlaying = this._playerInfo.playbackStatus === 'Playing';

        this._pillTitle.text = hasTrack ? this._playerInfo.title : 'No Media';
        this._pillArtist.text = hasTrack ? this._playerInfo.artist : '';
        this._pillSep.visible = hasTrack && Boolean(this._playerInfo.artist);
        this._pillArtist.visible = hasTrack && Boolean(this._playerInfo.artist);

        this._cardTitle.text = hasTrack ? this._playerInfo.title : 'Not Playing';
        this._cardArtist.text = hasTrack
            ? (this._playerInfo.artist || this._playerInfo.identity || '')
            : 'Start playing music to control it here';

        const ppSvg = GLib.build_filenamev([
            this._ext.path,
            'icons',
            isPlaying ? 'pause.svg' : 'play.svg',
        ]);
        if (GLib.file_test(ppSvg, GLib.FileTest.EXISTS)) {
            this._playPauseIcon.gicon = Gio.icon_new_for_string(ppSvg);
        } else {
            this._playPauseIcon.gicon = null;
            this._playPauseIcon.icon_name = isPlaying
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic';
        }

        // Crisp plus.svg for single player; refresh icon when cycling multiple players
        const actionIcon = this._actionBtn.get_child();
        if (actionIcon) {
            if (this._players.length > 1) {
                actionIcon.gicon = null;
                actionIcon.icon_name = 'view-refresh-symbolic';
                actionIcon.icon_size = 18;
            } else {
                const plusSvg = GLib.build_filenamev([this._ext.path, 'icons', 'plus.svg']);
                if (GLib.file_test(plusSvg, GLib.FileTest.EXISTS)) {
                    actionIcon.gicon = Gio.icon_new_for_string(plusSvg);
                    actionIcon.icon_size = 28;
                } else {
                    actionIcon.gicon = null;
                    actionIcon.icon_name = 'list-add-symbolic';
                    actionIcon.icon_size = 18;
                }
            }
        }

        if (isPlaying)
            this._pillRoot.add_style_pseudo_class('playing');
        else
            this._pillRoot.remove_style_pseudo_class('playing');

        this._updateAppBadge();
        this._updateProgressUI();
    }

    _updateProgressUI() {
        const len = this._playerInfo.lengthUs || 0;
        const pos = this._getInterpolatedPositionUs();
        const ratio = len > 0 ? Math.max(0, Math.min(1, pos / len)) : 0;

        this._seekSlider.setValue(ratio);
        this._elapsedLabel.text = formatTimeUs(pos);
        this._durationLabel.text = formatTimeUs(len);

        this._updatePillProgress(ratio);
    }

    _updatePillProgress(forcedRatio = null) {
        const len = this._playerInfo.lengthUs || 0;
        const ratio = forcedRatio !== null
            ? forcedRatio
            : (len > 0 ? Math.max(0, Math.min(1, this._getInterpolatedPositionUs() / len)) : 0);

        const wrapW = this._pillProgressWrap.width;
        if (wrapW <= 0)
            return;
        const fillW = ratio > 0 ? Math.max(2, Math.round(wrapW * ratio)) : 0;
        this._pillProgressFill.set_size(fillW, 2);
        this._pillProgressFill.set_position(0, 0);
    }

    _resetPlayerInfo() {
        this._activeBus = null;
        this._playerInfo = {
            busName: null,
            identity: '',
            desktopEntry: '',
            playbackStatus: 'Stopped',
            title: 'Not Playing',
            artist: '',
            album: '',
            artUrl: '',
            trackId: '',
            lengthUs: 0,
            positionUs: 0,
            positionTimestamp: 0,
            canPlay: false,
            canPause: false,
            canNext: false,
            canPrev: false,
            canSeek: false,
            canRaise: false,
            url: '',
        };
        this._currentArtPath = null;
        this._applyAlbumArt(null);
        this._stopPollTimer();
        this._renderUI();
    }

    _updateVisibility() {
        const showIdle = this._settings.get_boolean('show-when-idle');
        const hasPlayer = Boolean(this._activeBus);
        this._setPanelVisible(hasPlayer || showIdle);
    }

    _clearPlayerSub() {
        if (this._playerSubId) {
            Gio.DBus.session.signal_unsubscribe(this._playerSubId);
            this._playerSubId = 0;
        }
    }

    destroy() {
        this._destroyed = true;
        this._stopPollTimer();
        this._clearPlayerSub();

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._nameOwnerSubId) {
            Gio.DBus.session.signal_unsubscribe(this._nameOwnerSubId);
            this._nameOwnerSubId = 0;
        }
        if (this._settingsChangedIds) {
            for (const id of this._settingsChangedIds)
                this._settings.disconnect(id);
            this._settingsChangedIds = [];
        }
        if (this._trackedSink && this._sinkNotifyId) {
            try {
                this._trackedSink.disconnect(this._sinkNotifyId);
            } catch (_e) {
                // ignore
            }
            this._trackedSink = null;
            this._sinkNotifyId = 0;
        }
        if (this._mixer) {
            for (const id of this._mixerSignals || []) {
                try {
                    this._mixer.disconnect(id);
                } catch (_e) {
                    // ignore
                }
            }
            this._mixerSignals = [];
            try {
                this._mixer.close();
            } catch (_e) {
                // ignore
            }
            this._mixer = null;
        }
        if (this._soup) {
            this._soup.abort();
            this._soup = null;
        }

        super.destroy();
    }
});

export default class GlassMusicPillExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._addIndicator();

        this._posChangedId = this._settings.connect('changed::panel-position', () => {
            this._reposition();
        });
        this._idxChangedId = this._settings.connect('changed::panel-index', () => {
            this._reposition();
        });
    }

    _resolvePanelPlacement() {
        const position = this._settings.get_string('panel-position') || 'left';
        let index = this._settings.get_int('panel-index');

        // Clamp / ensure non-overlapping defaults if user left index at 0 for left/center
        if (position === 'left' && index < 1)
            index = 1; // Always sit AFTER the Activities pill
        else if (position === 'center' && index < 1)
            index = 1; // Always sit AFTER the clock
        else if (index < 0)
            index = 0;

        return {position, index};
    }

    _addIndicator() {
        if (Main.panel.statusArea[this.uuid]) {
            try {
                Main.panel.statusArea[this.uuid].destroy();
            } catch (_e) {
                // ignore
            }
            delete Main.panel.statusArea[this.uuid];
        }

        this._indicator = new GlassMusicIndicator(this);
        const {position, index} = this._resolvePanelPlacement();
        Main.panel.addToStatusArea(this.uuid, this._indicator, index, position);
    }

    _reposition() {
        if (!this._indicator)
            return;
        this._indicator.destroy();
        this._indicator = null;
        delete Main.panel.statusArea[this.uuid];
        this._addIndicator();
    }

    disable() {
        if (this._posChangedId) {
            this._settings.disconnect(this._posChangedId);
            this._posChangedId = 0;
        }
        if (this._idxChangedId) {
            this._settings.disconnect(this._idxChangedId);
            this._idxChangedId = 0;
        }
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        delete Main.panel.statusArea[this.uuid];
        this._settings = null;
    }
}
