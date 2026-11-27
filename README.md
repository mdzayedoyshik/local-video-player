# Local Video Player

A browser extension for Brave and Chrome that plays local video files with full subtitle support:
external and embedded MKV subtitles, automatic subtitle sync to speech, dual audio switching and
complete playback controls. It can also replace the system default video app on Linux.

No server, no uploads, no dependencies. Everything runs locally in the browser.

![Player with subtitle panel and auto sync result](docs/subtitles-panel.png)

## Features

**Subtitles**
- External SRT, WebVTT, ASS/SSA and MicroDVD files, with automatic encoding detection (UTF-8, UTF-16, Windows-1252)
- Embedded MKV/WebM tracks: SRT, ASS/SSA, WebVTT and Blu-ray PGS image subtitles, streamed from the file in chunks so multi-GB files never load into memory
- Smart matching of subtitle files to videos: same name, `Name.en.srt`, same episode code (S04E01) or same title and year
- Styling: size, position, text and background color, background opacity, font, outline/shadow/raised edges, bold and italic, all remembered
- Delay adjustment in 100 ms steps, saved per video

**Auto sync to speech**
- Detects speech in the audio track and aligns the subtitle to it
- Corrects frame-rate drift (for example 25 fps subtitles on a 23.976 fps video)
- Full audio analysis for files up to about 900 MB (a few seconds); larger files are sampled silently at 4x speed
- Shows a confidence level, with one-click undo

**Audio**
- Dual audio track menu with language, track name and codec
- Remembers the preferred language and selects it automatically
- Detects tracks the browser cannot decode (AC3, EAC3, DTS, TrueHD) and switches to a playable one
- Volume boost up to 200%

**Playback**
- Seek bar with thumbnail preview, ±10 s skip, frame stepping, speed 0.25x to 3x
- A-B loop, loop file, fit/fill/stretch, brightness/contrast/saturation
- Screenshots, picture-in-picture, fullscreen
- Playlist with auto-play next and resume where you left off
- Keyboard shortcuts for everything (press `?` in the player)

![Playback with subtitles](docs/player.png)

## Installation

1. Clone or download this repository
2. Open `brave://extensions` (or `chrome://extensions`) and enable **Developer mode**
3. Click **Load unpacked** and select the repository folder
4. Open the extension's **Details** and enable **Allow access to file URLs**
   (required for opening files directly and for default-player mode; drag and drop works without it)
5. For dual audio switching, enable `brave://flags/#enable-experimental-web-platform-features`
   (or `chrome://flags/...`) and relaunch the browser

Open the player from the toolbar icon or with `Alt+Shift+V`, then drop a video and its subtitle onto it.

## Use as the default video player

**In the browser:** with file access enabled, any local video opened in the browser
(dragged onto a tab or opened through a `file://` link) is handed to the player automatically.

**System-wide on Linux (GNOME and other XDG desktops):**

```bash
./desktop/install.sh
```

Video files then open in the player as a standalone app window. The rest of the folder is queued as a
playlist and matching subtitles load automatically. `./desktop/install.sh --uninstall` removes the
integration and restores the previous default apps.

The launcher uses `brave-browser` by default. To use another Chromium browser, change the `BRAVE`
default in `desktop/lvp-open` (for example to `google-chrome`) before installing.

## Keyboard shortcuts

| Key | Action | Key | Action |
| --- | --- | --- | --- |
| `Space` / `K` | Play / pause | `C` | Toggle subtitles |
| `←` `→` | Seek 5 s (Shift: 1 s) | `V` | Cycle subtitle track |
| `J` `L` | Seek 10 s | `T` | Cycle audio track |
| `Ctrl` + `←` `→` | Previous / next subtitle line | `A` | Auto sync subtitles |
| `,` `.` | Frame step | `G` `H` | Subtitle delay -/+ 100 ms |
| `↑` `↓` | Volume | `-` `=` | Subtitle size |
| `[` `]` | Speed | `Shift` + `↑` `↓` | Subtitle position |
| `F` | Fullscreen | `B` | A-B loop |
| `I` | Picture-in-picture | `S` | Screenshot |
| `N` `P` | Next / previous video | `?` | All shortcuts |

## Codec support

The player uses the browser's own decoders. Files with these codecs need conversion:

- **AC3, EAC3, DTS, TrueHD audio** play without sound. `tools/fix-audio.sh` converts only those
  tracks to AAC and copies video, subtitles and other tracks untouched:
  ```bash
  ./tools/fix-audio.sh movie.mkv
  ./tools/fix-audio.sh /path/to/folder    # every .mkv/.mp4 in the folder
  ```
- **HEVC (H.265) video** plays only where the browser has hardware decoding for it. Re-encode with
  `ffmpeg -i in.mkv -map 0 -c copy -c:v libx264 -crf 20 out.mkv`
- **AVI (DivX/Xvid), WMV and MPEG-2** are not supported by browsers.

The player detects these cases and shows a notice. Both scripts require `ffmpeg`.

## How it works

| File | Responsibility |
| --- | --- |
| `player.js` | Player UI, controls, playlist, audio tracks, default-player file handling |
| `subtitles.js` | Subtitle decoding and parsing (SRT, VTT, ASS/SSA, MicroDVD) |
| `mkv.js` | Streaming Matroska parser for embedded subtitle tracks, including PGS bitmap decoding |
| `sync.js` | Speech detection and offset/frame-rate search for auto sync |
| `background.js` | Toolbar action and takeover of `file://` video navigation |

Auto sync builds a 10 ms speech-activity timeline from the speech band (300 to 3400 Hz) of the audio,
then searches offsets of up to ±3 minutes across common frame-rate ratios. Prefix sums make each
candidate O(number of cues), so a full search over a feature-length film takes well under a second.

## Limitations

- Custom subtitles are not shown in picture-in-picture (a browser limitation)
- VobSub and DVB image subtitles are listed but cannot be rendered
- Audio track switching depends on the browser flag described above

## License

[MIT](LICENSE)
