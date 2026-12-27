<div align="center">

<img alt="SPlayer-Next logo" width="120" height="120" src="public/icons/favicon.png" />

# SPlayer-Next

A cross-platform desktop music player with native audio playback, intelligent mixing, synchronized video, and expressive lyrics.

Maintained by [TEDDY](https://github.com/ThisIsTeddyBear), building on the work of [SPlayer](https://github.com/SPlayer-Dev/SPlayer) and [SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next) contributors.

[![Stars](https://img.shields.io/github/stars/ThisIsTeddyBear/SPlayer-Next?style=flat)](https://github.com/ThisIsTeddyBear/SPlayer-Next/stargazers)
[![Release](https://img.shields.io/github/v/release/ThisIsTeddyBear/SPlayer-Next)](https://github.com/ThisIsTeddyBear/SPlayer-Next/releases/latest)
[![License](https://img.shields.io/github/license/ThisIsTeddyBear/SPlayer-Next)](LICENSE)
[![CI](https://github.com/ThisIsTeddyBear/SPlayer-Next/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ThisIsTeddyBear/SPlayer-Next/actions/workflows/ci.yml)

[Download](https://github.com/ThisIsTeddyBear/SPlayer-Next/releases/latest) · [User guide](docs/en/guide.md) · [What's new in 2.0](CHANGELOG.md#200) · [Report an issue](https://github.com/ThisIsTeddyBear/SPlayer-Next/issues)

</div>

## What's new in 2.0

- **Auto DJ** analyzes tempo, musical key, energy, and song structure to select and mix upcoming tracks. Choose a mixing style, track length, or transition length, lock the next track, and save a DJ set for later.
- **Companion video** synchronizes a matching local video to your audio, with automatic framing, ambient lighting, timed lyric overlays, and a video-aware queue.
- **A redesigned home and player** bring featured mixes, album spotlights, listening history, recent discoveries, and an artwork-driven theme across the application.
- **Better music discovery and organization** include recognition history, Apple metadata search across US and Indian storefronts, Spotify artist images, and improved WAV and FLAC tag editing.
- **Playback and lyric improvements** include source-based audio quality badges, improved Indic lyric rendering, safer track switching, improved caching, and native performance and reliability fixes.

Read the [complete changelog](CHANGELOG.md) and [upgrade instructions](docs/en/upgrade.md).

## Features

| Area          | Capabilities                                                                                                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Audio         | MP3, FLAC, WAV, AAC, OGG, APE and more via Rust and FFmpeg, EQ, loudness normalization, speed/pitch, gapless playback and fades                            |
| Audio output  | Windows WASAPI exclusive output, bit-perfect status, output device selection, detailed source and output quality information                               |
| Lyrics        | TTML, JSON, LyS, YRC, QRC, KRC, LRC, SRT and ASS, word-level timing, translations, romanization, desktop lyrics, Dynamic Island and Windows taskbar lyrics |
| Auto DJ       | Tempo/key analysis, beat matching, harmonic mixing, smart cue points, transition planning and saved sessions                                               |
| Visuals       | Cover-driven themes, animated player backgrounds, FFT spectrum and synchronized local companion video                                                      |
| Library       | Local folders, playlists, favorites, metadata and cover editing, listening statistics and downloads                                                        |
| Streaming     | Subsonic-compatible servers (including Navidrome), Jellyfin and Emby, with multiple server support                                                         |
| Discovery     | Shazam-powered music recognition on supported Windows and Linux systems, history and metadata lookup                                                       |
| Integration   | Windows SMTC, macOS Now Playing, Linux MPRIS, Discord Rich Presence, global shortcuts and Windows taskbar controls                                         |
| Extensibility | Music source and control plugins, authenticated HTTP/WebSocket APIs and local MCP integration                                                              |

## Download and install

Get the latest published build from [GitHub Releases](https://github.com/ThisIsTeddyBear/SPlayer-Next/releases/latest). Choose the package that matches your operating system and CPU architecture.

| Operating system | Architectures                  | Packages                                                  |
| ---------------- | ------------------------------ | --------------------------------------------------------- |
| Windows 10/11    | x64, arm64                     | NSIS installer (`-setup.exe`), portable (`-portable.exe`) |
| macOS            | Intel x64, Apple Silicon arm64 | `.dmg`, `.zip`                                            |
| Linux            | x64, arm64                     | `.AppImage`, `.deb`, `.rpm`, `.tar.gz`, `.pacman`         |

The Windows installer supports in-app updates. Portable and macOS users can follow the download prompt for manual updates. Package availability depends on the published release. See the [download guide](docs/en/download.md) for channels and platform-specific troubleshooting.

If upgrading from 1.0.0, close the application and back up your data before installation. See the [2.0 upgrade guide](docs/en/upgrade.md).

## Documentation

- [Getting started and playback](docs/en/guide.md)
- [Auto DJ](docs/en/auto-dj.md) and [Companion video](docs/en/companion-video.md)
- [Streaming setup](docs/en/streaming.md) and [plugin usage](docs/en/plugins-usage.md)
- [HTTP API](docs/en/api.md), [WebSocket API](docs/en/socket.md), [MCP](docs/en/mcp.md) and [plugin development](docs/en/plugins/index.md)
- [Contributing](docs/en/contributing.md) and [native modules](docs/en/native.md)
- [Privacy policy](docs/en/privacy.md) and [user agreement](docs/en/agreement.md)

## Development

### Requirements

- Node.js 22.19.0 or newer
- pnpm, pinned to `11.5.2` in `package.json`
- Stable Rust toolchain and platform build tools for native modules
- On Linux, the ALSA, D-Bus, PipeWire and PulseAudio development packages plus `pkg-config` and `clang`

```bash
git clone https://github.com/ThisIsTeddyBear/SPlayer-Next.git
cd SPlayer-Next
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` builds native modules in debug mode before launching Electron. Renderer-only development can use `SKIP_NATIVE_BUILD=true pnpm dev` when compatible native binaries are already available.

### Build and validate

```bash
pnpm typecheck             # Main, preload, renderer and lyric windows
pnpm lint
pnpm test                  # TypeScript and Vue regression tests
pnpm test:native           # Rust workspace tests on Windows
pnpm build:native          # Native addons only
pnpm build                 # Native addons, typecheck and application bundles
pnpm build:win             # Windows packages
pnpm build:mac             # macOS packages
pnpm build:linux           # Linux packages
pnpm docs:dev              # Local documentation site
pnpm docs:build            # Production documentation build
```

On macOS and Linux, run `cargo test --workspace --exclude taskbar-lyric --exclude taskbar-thumbnail` for platform-compatible native tests. Package builds run on native operating systems and architectures. See [contributing](docs/en/contributing.md) for additional commands.

## Architecture

SPlayer-Next uses Electron for desktop integration, Vue 3 and TypeScript for the interface, SQLite for the library, and Rust/NAPI-RS for native audio and system features.

| Directory           | Responsibility                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `electron/main/`    | Playback, IPC, library, streaming, downloads and native services                           |
| `electron/preload/` | Sandboxed, typed renderer bridge                                                           |
| `src/`              | Player, library, settings, themes and lyrics UI                                            |
| `native/`           | Audio engine, audio capture, media controls, taskbar lyrics, taskbar thumbnails and OpenCC |
| `windows/`          | Desktop lyric, Dynamic Island and taskbar lyric windows                                    |
| `shared/`           | Shared types, defaults and utilities                                                       |
| `docs/`             | VitePress user and developer documentation                                                 |

## Acknowledgements and license

Thanks to the original [SPlayer](https://github.com/SPlayer-Dev/SPlayer), [SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next), [applemusic-like-lyrics](https://github.com/Steve-xmh/applemusic-like-lyrics), [NeteaseCloudMusicApiEnhanced](https://github.com/neteasecloudmusicapienhanced/api-enhanced), and the open-source contributors whose work makes this project possible.

SPlayer-Next is released under the [GNU Affero General Public License v3.0](LICENSE). Original copyright and license notices remain with their respective contributors.

The application provides playback and organization tools for media you are authorized to access. Optional third-party services and plugins have their own terms, availability, and privacy practices.
