<div align="center">
  <img src="src-tauri/icons/128x128.png" alt="Capsule App Icon" width="96" height="96" />

  <h1>Capsule</h1>

  <p><strong>A dark glassmorphic, Bento-pill desktop HUD for Windows 11</strong></p>

  <p>
    <a href="../../releases/tag/v1.2.1">
      <img src="https://img.shields.io/badge/release-v1.2.1-38bdf8?style=flat-square" alt="Version v1.2.1" />
    </a>
    <img src="https://img.shields.io/badge/platform-Windows%2011-0078D4?style=flat-square" alt="Windows 11" />
    <img src="https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2" />
    <img src="https://img.shields.io/badge/React%20%2B%20TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="React + TypeScript" />
    <img src="https://img.shields.io/badge/Rust-000000?style=flat-square&logo=rust&logoColor=white" alt="Rust" />
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/license-MIT-22c55e?style=flat-square" alt="MIT License" />
    </a>
  </p>

  <br />

  <!-- DONE: Record a 5-second seamless loop (60fps, ~1200px wide) showing the top-docked Capsule bar on a clean Windows 11 wallpaper, hovering across Bento pills to highlight spring physics, and opening a widget popover (e.g., Calendar or Weather). Save to docs/assets/capsule-hero.gif -->
  <img src="docs/assets/capsule-hero.gif" alt="Capsule desktop HUD demo" width="840" />
</div>

---

## Features

- **Bento-Pill Glassmorphic Dock:** Translucent capsules with Framer Motion spring physics, drag-and-drop HUD widget reordering, per-pixel click-through transparent gaps, multi-monitor selection, and automatic multi-row wrapping on portrait displays.
- **Dual Overlay Modes & Boot Integration:** Seamlessly switch between a Desktop-Pinned wallpaper layer and an Always-on-Top HUD using the global shortcut (`Left Ctrl + Alt`) or the system tray menu, with native Windows Startup on Boot support.
- **Clock, Pomodoro & Timers:** Live clock capsule that expands into a tabbed time-management hub featuring a customizable Pomodoro focus timer, countdown timer, and lap stopwatch with drift-free timing and a synthesized Web Audio chime.
- **Universal Media & Per-App Volume:** Live track metadata, album art, transport controls, and a smart WASAPI volume slider that automatically targets the active media player (with master volume fallback), expanding into a full player with a seekable playback timeline, LRCLIB live synced lyrics, and session play history—powered by Windows SMTC and Core Audio with zero API keys.
- **Multi-Calendar Sync:** Supports both Google Calendar (OAuth 2.0 PKCE) and iCalendar (`.ics`) feed URLs across multiple color-coded calendars, complete with a monthly calendar popover and next-event countdown.
- **Weather, RSS News & Daily To-Do:** Location-configurable weather via Open-Meteo (no API key required), a customizable RSS/Atom news feed reader, a persistent local checklist, and individual widget visibility toggles.

<div align="center">
  <!-- DONE: Capture a high-DPI screenshot showing the expanded Calendar/To-Do popovers alongside the Settings panel. Save to docs/assets/capsule-popovers.png -->
  <img src="docs/assets/capsule-popovers.png" alt="Capsule expanded popovers and settings panel" width="840" />
</div>

---

## Tech Stack

| Layer | Technology | Role |
| :--- | :--- | :--- |
| **App Framework** | [Tauri v2](https://v2.tauri.app/) | Lightweight native shell, WebView2 host, tray & NSIS bundler |
| **Native Backend** | [Rust](https://www.rust-lang.org/) + [`windows`](https://crates.io/crates/windows) | Win32 Z-order pinning, keyboard hook, SMTC media, Core Audio, OAuth PKCE & `.ics` parser |
| **UI Framework** | [React 19](https://react.dev/) | Modular widget architecture and reactive state |
| **Language** | [TypeScript](https://www.typescriptlang.org/) | End-to-end typed IPC bridge and widget models |
| **Styling** | [Tailwind CSS](https://tailwindcss.com/) | Dark & Clear Glass Bento-pill styling and responsive wrapping |
| **Motion** | [Framer Motion](https://www.framer.com/motion/) | Spring-driven capsule hover, popover, and dock transitions |

---

## Installation & Setup

### Download & Install

1. Download **`Capsule_1.2.1_x64-setup.exe`** from the [Releases](../../releases) page.
2. Run the installer. Capsule uses a per-user NSIS installer (`currentUser`), so no administrator or UAC elevation prompt is required.
3. Launch **Capsule** from the Start Menu (and optionally enable **Startup on Boot** in Settings).

> **Windows SmartScreen Note:** Because Capsule is an unsigned open-source binary, Windows Defender SmartScreen may display a *"Windows protected your PC"* prompt on first launch. Click **More info → Run anyway** to proceed.

---

### Connecting Google Calendar

Capsule stores all calendar URLs, OAuth credentials, and refresh tokens strictly locally on your machine—nothing is sent to any third-party server. Choose either method inside **Capsule Settings → Calendar Source**:

#### Option A: 15-Second `.ics` Feed URL (No Cloud Setup)

1. Open [Google Calendar](https://calendar.google.com/) in your browser and click the gear icon → **Settings**.
2. Under **Settings for my calendars**, select the calendar you want to display.
3. Scroll to **Integrate calendar** and copy your **Secret address in iCal format** (`https://calendar.google.com/calendar/ical/.../basic.ics`).
4. In Capsule, open **Settings → Calendar Source → Calendar URL (.ics)**, enter a name, pick a color, paste the URL, and click **Add**. Repeat for as many calendars as you like.

#### Option B: Google Account (OAuth 2.0 PKCE)

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and create a new project (e.g., `Capsule Desktop`).
2. Go to **APIs & Services → Library**, search for **Google Calendar API**, and click **Enable**.
3. Go to **APIs & Services → OAuth consent screen**, choose **External** (or Internal for Workspace), fill in the required app name/email fields, add the `.../auth/calendar.readonly` scope, and add your Google account under **Test users**.
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
5. Select **Desktop app** as the Application type, click **Create**, and copy the generated **Client ID** and **Client Secret**.
6. In Capsule, open **Settings → Calendar Source → Google Account (OAuth)**, paste your Client ID and Client Secret, and click **Sign in with Google** to authorize in your browser.

---

### Building from Source

#### Prerequisites

- [Node.js 20+](https://nodejs.org/) (LTS)
- [Rust (stable)](https://rustup.rs/) with the MSVC Windows toolchain
- [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (preinstalled on Windows 11)

#### Commands

```powershell
# 1. Install frontend dependencies
npm install

# 2. Run in development mode with hot reload
npm run tauri dev

# 3. Build the production Windows NSIS installer
npm run tauri build
```

The production installer will be generated at:

```text
src-tauri/target/release/bundle/nsis/Capsule_1.2.1_x64-setup.exe
```

---

## AI Disclosure

This project was developed with the assistance of AI tools across **frontend UI/styling** (React, Tailwind CSS, Framer Motion), **backend & OS integration** (Rust, Tauri v2, Windows APIs), and **documentation**. All architecture, debugging, and final verification were conducted under the author's direction and oversight.

---

## License

Licensed under the [MIT License](LICENSE).
