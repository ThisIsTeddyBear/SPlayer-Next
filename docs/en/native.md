# Native Modules

Performance-sensitive features are implemented in **Rust**, compiled with [NAPI-RS](https://napi.rs/) into Node native addons, and loaded on demand by the main process. All modules live under `native/`.

## Modules

| Module              | Responsibility                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| `audio-engine`      | FFmpeg decoding, rodio playback, FFT, cover extraction, audio analysis, mixing and video matching |
| `audio-capture`     | System audio capture on Windows and Linux for music recognition                                   |
| `media-ctrl`        | Windows SMTC, Linux MPRIS, macOS Now Playing, and Discord RPC                                     |
| `taskbar-lyric`     | Windows taskbar lyric rendering                                                                   |
| `taskbar-thumbnail` | Replaces Windows taskbar thumbnail and Peek preview with album art                                |
| `opencc`            | Chinese simplified/traditional text conversion for lyrics                                         |

### audio-engine

- Decodes MP3, FLAC, WAV, AAC, OGG, APE, and more through `ffmpeg_audio`.
- Outputs through rodio with fades, speed/pitch control, loudness normalization, and an equalizer.
- Produces realtime FFT data for visualizations and lyric motion.
- Extracts cover thumbnails while decoding.
- Streams remote audio through `ffmpeg_audio::HttpAudioSource`. `HttpCancelHandle` supports immediate cancellation and seek reset, while `reqwest` and `rustls` handle TLS without system FFmpeg dependencies.
- Analyzes tempo, beat and phrase positions, energy and musical key for Auto DJ.
- Provides the dedicated Auto DJ mixing engine and computes audio-to-video correspondence for local companion videos.
- Supports native FLAC and WAV metadata editing in addition to other supported tag formats.

### audio-capture

Captures audio through WASAPI loopback on Windows and PulseAudio on Linux for music recognition. This module is built for Windows and Linux.

### media-ctrl

Provides system media controls on Windows, Linux, and macOS, plus Discord Rich Presence.

### taskbar-lyric

Renders lyrics in the Windows taskbar and adapts to theme and taskbar state.

### taskbar-thumbnail

Uses DWM iconic representation on Windows to replace the taskbar hover thumbnail and full-size Peek preview with album artwork.

### opencc

Uses ferrous-opencc for Chinese text conversion in the lyrics pipeline.

## Building

Install the **Rust toolchain** through [rustup](https://rustup.rs/). `pnpm dev` and `pnpm build` compile native modules automatically.

```bash
pnpm build:native
pnpm build:native --dev
```

NAPI-RS generates each module's `index.d.ts`. The main process imports them through aliases:

```text
@splayer/audio-engine      → native/audio-engine
@splayer/audio-capture     → native/audio-capture
@splayer/media-ctrl        → native/media-ctrl
@splayer/taskbar-lyric     → native/taskbar-lyric
@splayer/taskbar-thumbnail → native/taskbar-thumbnail
@splayer/opencc            → native/opencc
```

::: tip Skipping native builds
For renderer-only work, set `SKIP_NATIVE_BUILD=true`:

```bash
SKIP_NATIVE_BUILD=true pnpm dev
```

:::

::: warning Do not edit generated declarations
Do not edit `native/*/index.d.ts`. Import native types from `@splayer/*`.
:::
