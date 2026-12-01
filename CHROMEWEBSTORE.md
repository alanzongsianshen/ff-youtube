# Chrome Web Store Listing — Hush Skip for YouTube

> Last Updated: 2026-12-01

## Store Listing

**Extension Name**
Hush Skip for YouTube
<!-- From _locales/*/messages.json `extName`. zh_TW: 跳過他說話, zh_CN: 跳过他说话. -->

**Short Description**
Fast-forwards or jumps past YouTube segments while a chosen speaker is talking, then resumes normal speed when they stop.

**Detailed Description**

Skip one speaker in YouTube videos. Pick a voice once, and the extension jumps or fast-forwards through their lines every time they speak.

Features:
- Learns a voice from a stretch of the video you mark with "Mark start" (`Alt+Shift+S`) and "Mark end" (`Alt+Shift+E`)
- Splits the sample into separate voices so you can listen, name them, merge multiple enrollments of the same speaker ("Merge into…"), and pick the right one(s)
- Keeps a list of voices across videos; optionally skip several voices at once
- Multiple skip styles: Jump ahead (fixed 3–60s step), Adaptive jump (`4s → 7s → 10s` scaling on consecutive matches), Fast-forward 8×, or Fast-forward 16× (muted)
- Live settings updates: threshold, skip style, step, and ticked voices take effect immediately without stopping and restarting
- Keyboard shortcuts (`Alt+Shift+S` mark start, `Alt+Shift+E` mark end, `Alt+Shift+K` start/stop) with a brief on-video HUD toast
- Silero VAD speech gating ahead of WavLM speaker embeddings for better rejection of music and non-speech audio
- Keeps skipping when you move to the next video in the same tab
- Adjustable sensitivity with a live match score and model download percentage progress (`Loading model (42%)…`)
- All listening happens on your computer; audio is never uploaded

How to use:
1. Open a YouTube video where the person you want to skip is talking.
2. Click the extension icon, then "Mark start" and "Mark end" around a stretch where they speak (or press `Alt+Shift+S` and `Alt+Shift+E`). Without marks, it records from now for a set number of seconds.
3. Choose "Enroll voices from range". The video replays that stretch once while the extension listens.
4. Play each voice sample and tick the one(s) you want to skip. You can rename, delete, or use "Merge into…" to combine multiple enrollments of the same speaker.
5. On any YouTube tab, click the icon and choose "Start skipping" (or press `Alt+Shift+K`). Adjust threshold, skip style, or ticked voices live at any time.

Privacy:
Tab audio is analyzed on your device only. Saved voice samples and settings stay in your browser and are never sent anywhere. The first run downloads the Silero VAD (~2 MB) and quantized `q8` WavLM (~100 MB, reused across WebGPU and WASM) model files once from Hugging Face; after that they work from local cache.

Limits:
You start skipping per tab by clicking the icon (or pressing `Alt+Shift+K` on the active tab). Works on one tab at a time.

**Category**
Fun
<!-- Alternative: Accessibility. -->

**Single Purpose**
Fast-forwards or jumps past YouTube playback while a user-selected speaker is talking.

**Primary Language**
English

**Localized**: en, zh_TW, zh_CN, ja, ko, es (name + description come from `_locales/`; add a translated listing per language in the dashboard).

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon | 128×128 PNG | ✅ Ready | icons/icon128.png |
| Screenshot 1 | 1280×800 or 640×400 | ⬜ Not created | |
| Screenshot 2 | 1280×800 or 640×400 | ⬜ Not created | |
| Small Promo Tile | 440×280 | ⬜ Not created | |

### Screenshot Notes
1. YouTube video playing with the popup open: start/end marks set, voice cards with one ticked and "Merge into…" action visible.
2. Popup during skipping: green "Listening, score 0.91" status, threshold slider, skip style selector (Jump ahead / Adaptive jump / Fast-forward 8× / 16×), and on-video HUD toast.

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| tabCapture | permissions | Captures the audio of the YouTube tab the user clicked the icon on (or invoked the start/stop shortcut on), so the extension can hear who is speaking. Capture starts only on user action ("Enroll", "Start skipping", or `Alt+Shift+K`) and stops on "Stop". |
| offscreen | permissions | Runs the on-device Silero VAD + WavLM voice matching on the captured tab audio. Background service workers cannot play or process audio streams, so a hidden page is needed for this. |
| storage | permissions | Saves the user's enrolled voices (names, short audio samples, voice fingerprints), ticked voices, skip style/step, marked start/end times, and sensitivity threshold locally so they persist between sessions. Nothing is synced or uploaded. |
| unlimitedStorage | permissions | Each enrolled voice keeps a short WAV sample (~200 KB) so the user can hear it again. Voices accumulate across enrollments, so the list can outgrow the default 10 MB local storage quota. Data stays local. |
| activeTab | permissions | Grants temporary access to the tab where the user opened the popup or triggered the shortcut, which is required before that tab's audio can be captured. No access to other tabs. |
| commands | manifest `commands` | Registers keyboard shortcuts (`Alt+Shift+S` mark start, `Alt+Shift+E` mark end, `Alt+Shift+K` start/stop skipping) so the user can mark ranges and toggle skipping without reopening the popup. |
| https://www.youtube.com/* | content_scripts | Changes the video's playback position/speed and mute state on YouTube pages while the chosen speaker is talking, then restores normal playback. During enrollment it reads the video's current time for start/end marks and replays that range once, and shows a brief on-video HUD toast for mark/skip feedback. Does not read or collect page content. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No — nothing is transmitted off the device.

Handled locally only:
- Tab audio: analyzed in memory to detect speech and match the chosen speaker; not recorded beyond the enroll step.
- Enroll step: each enrollment adds up to 4 short voice clips plus numeric voice fingerprints (and optional user-typed names, which can also be merged via "Merge into…") to `chrome.storage.local` so the user can review and pick voices. They stay until the user deletes them (✕) or uninstalls the extension.
- Start/end marks: two video timestamps kept in `chrome.storage.session`; cleared when the browser closes.

Network: on first use the extension downloads public speech model weights from Hugging Face (`huggingface.co`): Silero VAD (`onnx-community/silero-vad`, ~2 MB) for speech gating and the quantized `q8` WavLM speaker-embedding model (~100 MB, reused across both WebGPU and WASM). Both are cached locally afterwards and show download percentage progress during initial load. No user data is sent with those requests; they are plain file downloads (the user's IP address is visible to Hugging Face, as with any download).

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Website content (tab audio) | Processed locally | No | Detect speech & chosen speaker | No |
| All other types | No | No | — | No |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL**
TODO — host a short policy (e.g. GitHub Pages) stating: audio processed on device, voice samples stored locally only, one-time Silero VAD + WavLM `q8` model download from Hugging Face, no analytics, no data sharing.

## Distribution

**Visibility**: TODO (Public / Unlisted)
**Regions**: All regions

## Developer Info

**Publisher Name**: TODO
**Contact Email**: TODO (shown publicly)
**Support URL**: https://github.com/alanzongsianshen/ff-youtube/issues
**Homepage URL**: https://github.com/alanzongsianshen/ff-youtube

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 0.1.0 | 2026-12-01 | Initial release candidate: voice enroll from marked start/end range, Merge into… voice combining, saved voice list (rename, delete, multi-voice skip), Jump ahead / Adaptive jump (`4s → 7s → 10s`) / Fast-forward 8× & 16×, live settings updates, Silero VAD speech gating + shared ~100 MB `q8` WavLM model with download percentage progress, keyboard shortcuts (`Alt+Shift+S`, `Alt+Shift+E`, `Alt+Shift+K`) with on-video HUD toast, 6 languages, and deterministic `npm run pack` release zip. | Draft |

## Release Archive Workflow

Build and verify the Chrome Web Store upload package with:

```sh
npm install          # populates vendor/ via scripts/vendor.js
npm test             # runs offline unit, runtime, i18n, and pack tests
npm run pack         # builds dist/hush-skip-v<version>.zip
```

`npm run pack` executes `scripts/pack.js`, which ensures `vendor/` is populated, validates `manifest.json`, and deterministically writes `dist/hush-skip-v<version>.zip` from an explicit runtime allowlist (`manifest.json`, `sw.js`, `offscreen.html`, `offscreen.js`, `worklet.js`, `skipper.js`, `content.js`, `popup.html`, `popup.js`, PNG icons referenced in `manifest.json`, `_locales/*/messages.json`, and the 3 files in `vendor/`). Development and non-runtime files (`node_modules/`, `test/`, `scripts/`, `.git/`, `.worktrees/`, `dist/`, `icons/icon.svg`, `README.md`, `CHROMEWEBSTORE.md`) are excluded.

## Review Notes

### Known Issues / Limitations
- **Trademark:** name uses the "for YouTube" form to avoid implying affiliation.
- **Remote model:** the speech model weights (Silero VAD ~2 MB and WavLM `q8` ~100 MB, not executable code) are downloaded once from Hugging Face at runtime and shared across WebGPU and WASM. All JS and ORT WASM runtime files are bundled in `vendor/`. If a reviewer flags the model download, explain these are static ONNX weight files.
- **ZIP contents:** generated via `npm run pack` (`dist/hush-skip-v<version>.zip`), which includes `vendor/` and excludes `.git/`, `.worktrees/`, `node_modules/`, `test/`, `scripts/`, `dist/`, `icons/icon.svg`, `README.md`, and `CHROMEWEBSTORE.md`.
- Capture requires a user gesture per tab (clicking the icon or pressing `Alt+Shift+K`, Chrome `tabCapture` rule); one tab at a time.

### Rejection History
None yet.
