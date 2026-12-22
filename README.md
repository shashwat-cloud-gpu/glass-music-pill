# Glass Music Pill

A flat, minimal music status widget for the GNOME Shell top bar with a pop-out media card, high-DPI SVG controls, seek bar, volume slider, and inline audio output switcher.

## Screenshots

### Top Bar Widget & Media Card

![Glass Music Pill top bar widget and pop-out media card](assets/preview.jpg)

### Preferences

![Glass Music Pill preferences](assets/preferences.png)

## Features

- **Top bar widget**: Album art thumbnail, track title and artist, and a slim 2px progress bar along the bottom edge.
- **Pop-out media card**: Hero album art with dark fade scrim, track metadata, interactive seek slider with timestamps, transport controls (previous, play/pause, next, raise/cycle player), volume slider, and expandable audio output device picker.
- **Quick gestures**: Scroll on the top bar widget to adjust volume; middle-click to play/pause.
- **MPRIS integration**: Automatically tracks active players over D-Bus and switches to playing media.
- **Preferences**: Configure top bar position (left, center, right), maximum widget width, and idle visibility.

## Compatibility

- GNOME Shell **51**

## Installation

### From GNOME Extensions (Extension Manager / extensions.gnome.org)

Once approved on [extensions.gnome.org](https://extensions.gnome.org/), search for **Glass Music Pill** in Extension Manager or install it directly from the browser.

### From Source

```bash
gnome-extensions pack . \
  --extra-source=icons \
  --extra-source=LICENSE \
  --schema=schemas/org.gnome.shell.extensions.glass-music-pill.gschema.xml \
  --out-dir=dist \
  --force

gnome-extensions install --force dist/glass-music-pill@shashwat-cloud-gpu.github.io.shell-extension.zip
```

Log out and back in on Wayland (or reload GNOME Shell on X11), then enable it:

```bash
gnome-extensions enable glass-music-pill@shashwat-cloud-gpu.github.io
```

## Privacy & Network Access

When an active MPRIS media player provides an `http://` or `https://` `mpris:artUrl`, the extension downloads the album cover asynchronously using `libsoup3` and caches it under `~/.cache/glass-music-pill/`. Local `file://` artwork is loaded directly from disk. No telemetry or third-party requests are made.

## License

Licensed under the [GNU General Public License v3.0 or later](LICENSE) (`GPL-3.0-or-later`).
