# MediaDock for GNOME Shell

**Platform:** Linux — GNOME Shell 48 / 49 / 50 / 51 (Wayland & X11) | **UUID:** `mediadock@enricob`

**Direct Download (Latest Release):**
- **[Download Extension Package (`.zip`)](https://github.com/Castore1977/gnome-mediadock/releases/latest/download/mediadock@enricob.shell-extension.zip)**
- **[All Release Assets](https://github.com/Castore1977/gnome-mediadock/releases/latest)**

---

A lightweight bottom dock for **GNOME Shell** with **intellihide**, **hover MPRIS2 media controls** for music and video apps, and an option to **start directly on the desktop** (skipping the Activities Overview at login).

## Key Features

- **Native Bottom Dock:** Shows pinned favorites, running applications, a focus/running indicator dot, and the Show Apps button.
- **Intellihide:** Automatically hides when overlapped by windows and reappears on bottom-edge hover or when hovering the media popup.
- **Hover MPRIS2 Media Controls:** Hovering any app exposing an MPRIS2 player (e.g., Spotify, Spotify Web, browsers, VLC) shows a compact media popup with artwork, track title, artist, a **seekable progress bar** (automatically shown when the player exposes track duration, with drag/click/scroll scrubbing and zero background polling when hidden), play/pause/previous/next buttons, and an integrated **volume control** (per-app PipeWire/PulseAudio stream with MPRIS2/system fallback, mute toggle, slider, and mouse wheel / 2-finger trackpad scroll support on both the popup and the dock icon).
- **Dual Status Dots:**
  - Left dot: application running (small white dot) / focused (elongated white bar).
  - Right dot: active MPRIS2 player (green when playing, blue when paused/stopped).
- **Start on Desktop (Default: Enabled):** Optionally skips the GNOME Activities Overview at session startup (`disable-overview-on-startup`), with zero runtime overhead after `startup-complete`.
- **Native GTK4 / Libadwaita Preferences:** Configure icon size (`24–64 px`, default `48 px`) and startup behavior directly from GNOME Extensions.

---

## Installation

### Option 1 — Install the Ready-Made `.zip` (Recommended)
```bash
curl -LO https://github.com/Castore1977/gnome-mediadock/releases/latest/download/mediadock@enricob.shell-extension.zip
gnome-extensions install --force mediadock@enricob.shell-extension.zip
```
Then **log out and back in** (required on Wayland) and enable the extension:
```bash
gnome-extensions enable mediadock@enricob
```

### Option 2 — Build & Install from Source
```bash
git clone https://github.com/Castore1977/gnome-mediadock.git
cd gnome-mediadock
glib-compile-schemas schemas/
gnome-extensions pack --force \
  --extra-source=dock.js \
  --extra-source=intellihide.js \
  --extra-source=mediaPopup.js \
  --extra-source=mpris.js \
  --extra-source=volume.js \
  --schema=schemas/org.gnome.shell.extensions.mediadock.gschema.xml \
  .
gnome-extensions install --force mediadock@enricob.shell-extension.zip
```
Then **log out and back in** and enable it:
```bash
gnome-extensions enable mediadock@enricob
```

### Uninstall
```bash
gnome-extensions uninstall mediadock@enricob
```
