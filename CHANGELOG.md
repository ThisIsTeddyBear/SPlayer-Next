# Changelog

## 2.0.0

SPlayer-Next 2.0 is a major update focused on intelligent mixing, a redesigned listening experience, better local media support, and playback reliability. It includes the changes developed on `antigravity` since the 1.0.0 release snapshot.

### Added

- Auto DJ with native audio analysis for BPM, beat/downbeat position, musical key and Camelot compatibility, energy, and structural cue points.
- Native dual-track mixing, tempo alignment with pitch preservation, harmonic and energy-aware track selection, and transition planning with crossfade, gapless, and normal-playback fallbacks.
- Smart Mix, Party, Chill, Energy Build-up and Discovery modes, Full Track, Smart Cut and Quick Mix lengths, configurable transition bars, beat matching, harmonic mixing, and energy direction.
- Auto DJ controls for locking the next track, mixing immediately, monitoring preparation and transition progress, previewing cue points, viewing session history and saving or replaying sets.
- Companion video playback for matching local MP4, MKV and WebM files. Audio matching builds a synchronized video timeline while the original audio remains the playback source.
- Video synchronization cache, re-sync control, automatic framing and crop detection, ambient lighting, lyric overlays, a video timeline with matched and extended sections, and a compact video queue.
- Song-based, app-wide artwork gradients and matching accents with the **Follow Playing Song** appearance setting.
- Recognition history with up to 500 identified songs, individual removal, clear-all, and recent discoveries on Home.
- Apple metadata and artwork lookup using Indian and US storefronts, alongside existing providers.
- Spotify artist-image lookup and caching, with conservative name matching.

### Changed

- Redesigned Home with featured daily, library and favorites mixes, album spotlights, listening activity, quick actions, redesigned cards and continue-listening views.
- Refined full-player artwork, artist information, layout, queue, background styles, animations and lyric presentation.
- Improved track and album artwork loading, cover-based color extraction, stale-result handling, and theme contrast in light and dark modes.
- Source-aware audio quality classification using codec, sample rate, bit depth, and bitrate. Added an Unknown state for insufficient metadata and distinguished requested quality from loaded source quality.
- Expanded native WAV and FLAC tag editing, including preservation of audio and unrelated metadata when updating tags, lyrics or artwork.
- Improved local TTML lookup, lyric sidecar fallback and refresh controls, lyrics parsing/export, synchronization, and Indic grapheme handling including Hindi lyrics.
- Improved player, download, streaming synchronization, history, and native-media event handling. Expanded regression coverage for these paths.
- Restored the published 1.0.0 application/package identity for this distribution and prepared the stable 2.0.0 update channel.

### Fixed

**Playback and audio**

- Track selection, rapid switching, stale load results, cancellation, queue transitions, previous/next behavior, seek/A–B loop handling, and state restoration.
- Auto DJ handover, next-track preparation, mixing failures, session handling, transitions, and handling of manual playback controls.
- Native decoding, audio-output coordination, FFT processing, device watching, media-control updates, capture session cleanup and background work scheduling.
- Listening history and statistics updates around playback changes.

**Library, downloads and streaming**

- Library/database upserts and migrations, safe data reset, accurate deletion results, selection state, and stale library reloads.
- Streaming server switching, synchronization and stale snapshot handling, track resolution, and playlist/favorite actions.
- Download queue status, cancellation and retry behavior, cache cleanup, file naming and write failure handling.
- Metadata editor matching and concurrent/stale edit results, including WAV and FLAC edge cases.
- Settings persistence and error feedback, cache management, and storage reset failure handling.

**Lyrics and interface**

- Missing or invalid sidecar lyrics fall through to alternate local formats or embedded lyrics, and outdated requests are prevented from replacing the active track's lyrics.
- Fixed timestamp parsing, lyric serialization, word boundaries, seek behavior, and lyric updates in desktop, Dynamic Island, and taskbar windows.
- Artwork loading during track changes, queue visibility, full-player/video layouts, video alignment and crop, and ambient light presentation.
- Improved home, search and library loading/error states and selection behavior.

### Compatibility and removals

- The **Follow Playing Song** option replaces the former Global Tint setting and is enabled by default. Disable it in Appearance to restore your saved theme.
- Existing local and embedded lyrics, local TTML repositories and lyrics provided by connected servers remain supported. Removed obsolete online TTML and lyric-source ordering components. Lyric format priority remains configurable.
- Removed obsolete login, cloud-upload, FM and provider-format code left over from earlier implementations.
- Auto DJ uses a mixing output path. Bit-perfect playback is unavailable while that mode is active. Disable Auto DJ to return to the normal audio engine and its output settings.
- Companion video requires a local track with a matching video alongside it. Matching accuracy and playback depend on the recording and supported video codecs.
- Secure credential storage and authenticated external APIs established in the previous hardening work remain required. See the [upgrade guide](https://github.com/ThisIsTeddyBear/SPlayer-Next/blob/v2.0.0/docs/en/upgrade.md).
- Windows/macOS/Linux packaging is built for native x64 and arm64 targets. See the [download guide](https://github.com/ThisIsTeddyBear/SPlayer-Next/blob/v2.0.0/docs/en/download.md) for package selection.

### Release and development

- Expanded automated tests for Auto DJ analysis/ranking/planning, video matching and framing, audio metadata, playback, data persistence, streaming, downloads, lyric synchronization and quality classification.
- Improved macOS arm64 packaging by validating the Electron architecture and supplying the native Electron distribution explicitly.
- Stable releases are assembled as GitHub drafts after validation and six native-platform package builds. Review and test the draft assets before publishing.
- Updated the user guide, native module reference, upgrade instructions, privacy disclosures and maintainer release procedure.

## 1.0.0

First major release of the TEDDY-maintained distribution of [SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next).

- Refined desktop layout with a full player, dynamic background, adaptive themes and live audio spectrum.
- Shazam-powered music recognition from system audio.
- Windows WASAPI exclusive playback with bit-perfect status and detailed output information.
- Word-by-word lyrics with TTML, QRC, JSON, LRC, YRC, KRC, LyS, SRT and ASS support, plus desktop, Dynamic Island and Windows taskbar views.
- Local library, playlists, metadata editing, downloads, and Subsonic, Jellyfin and Emby streaming.
- System media controls, Last.fm scrobbling, Discord Rich Presence, plugins and external control APIs.

Original project contributors retain credit for their work under AGPL-3.0.
