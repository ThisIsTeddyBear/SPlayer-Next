# User Guide

This page covers the basics of SPlayer-Next. See [Download](/en/download) for installation packages.

## Playing music

- **Search and play:** Enter a song, artist, or album in the top search box, then play it or add it to the queue.
- **Queue:** Use sequential, shuffle, and repeat-one modes, and drag tracks to reorder them.
- **Quality and effects:** Select audio quality and enable fades, loudness normalization, the equalizer, playback speed, and pitch controls in Settings.

### Auto DJ and companion video

- Open **Auto DJ** in the player toolbar to analyze and mix songs from your queue. See the [Auto DJ guide](/en/auto-dj).
- Play a local track with a matching video file beside it and open the expanded player to use [Companion video](/en/companion-video).

### Home and appearance

Home offers featured mixes, album spotlights, recent listening, listening activity and recent recognition results. Use **Settings → Appearance → Follow Playing Song** to apply artwork-derived gradients and matching accents throughout the app. Turn it off to restore your saved appearance.

### Audio quality badges

The player badge describes the loaded source audio. Playback and download quality settings are requests; the delivered audio may differ. Before playback, list badges use the available library or provider metadata, which may describe the highest available version. Hover over a badge to see its source parameters, or open the full player's quality details.

| Badge        | Classification                                                                                                                                        |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hi-Res**   | Lossless or uncompressed linear PCM with at least 44.1 kHz and 16-bit resolution, and either a sample rate above 48 kHz or a bit depth above 16 bits. |
| **Lossless** | A recognized lossless codec or uncompressed linear PCM that does not qualify as Hi-Res. There is no minimum bitrate.                                  |
| **HQ**       | A recognized lossy codec at 320 kbps or above.                                                                                                        |
| **SQ**       | A recognized lossy codec at 192 kbps or above, below 320 kbps.                                                                                        |
| **LQ**       | A recognized lossy codec below 192 kbps.                                                                                                              |
| **Unknown**  | The codec is missing or unrecognized, or a lossy codec's bitrate is unavailable.                                                                      |

The Hi-Res rule follows the [JEITA examples published by the Japan Audio Society](https://www.jas-audio.or.jp/hi-res/definition). For example, 16-bit / 44.1 kHz PCM WAV is Lossless; 24-bit / 44.1 kHz, 24-bit / 48 kHz, and 16-bit / 88.2 kHz lossless audio are Hi-Res. Lossless audio with missing resolution metadata remains Lossless until its resolution can be established.

LQ, SQ, and HQ are SPlayer's bitrate categories, rather than universal quality standards. Bitrate does not indicate equal fidelity across different codecs. File extensions alone do not establish the encoding: WAV and AIFF containers require a recognized audio codec. Badges describe encoding and resolution; they do not verify recording provenance or detect upsampling. Audio output settings and Bit Perfect status are shown separately.

## Local music

1. Open **Settings → Local Music** or the library page and add folders to scan.
2. After scanning, browse the library by track, album, or artist.
3. Open the metadata editor for a local track to edit tags, cover art and lyrics. Metadata search includes Apple (US and India) and Spotify among its providers. Review matches before applying them to your files.

### Music recognition

Open Music Recognition from Home or the available recognition action. Start listening and play the music you want to identify through a supported audio capture device. The recognition service returns matching track metadata and links to external services.

Open **Recognition History** in the recognition dialog to revisit, remove, or clear discovered songs. Successful matches also appear in recent discoveries on Home.

## Streaming

Connect self-hosted Subsonic, Navidrome, Jellyfin, or Emby servers. See [Streaming Services](/en/streaming).

## Lyrics

SPlayer-Next supports TTML, JSON, LyS, YRC, QRC, KRC, LRC, SRT, and ASS, including word-by-word highlighting, translations, and romanization where available. Lyrics can be loaded from sidecar files, embedded tags, a local TTML library, or a connected streaming server. Set your preferred formats under **Settings → Lyrics**. Unreadable or invalid local sidecars fall through to other available lyrics.

### Local TTML library

If you maintain your own TTML files, select a local directory as a lyrics library:

- Turn on **Settings → Lyrics → Enable Local TTML Library** (Beta).
- Choose a folder containing `.ttml` files. Tracks are matched by metadata such as title and artist.
- When enabled, a valid local repository match takes precedence over other available lyrics. Refresh the repository after editing its contents.

### Lyrics windows

- **Desktop lyrics:** A configurable floating window with positioning, typography, colors, alignment, translations, word timing, locking, and click-through.
- **Dynamic Island:** A compact lyric strip centered at the top of the screen.
- **Taskbar lyrics (Windows):** Displays the current line in the Windows taskbar.

Toggle these windows from the player or tray menu and configure their styles independently.

## System integration

- **System media controls:** Windows SMTC, Linux MPRIS, and macOS Now Playing provide lock-screen, notification, and media-key control.
- **Discord status:** Optionally show the current track in Discord.
- **Global shortcuts:** Bind global playback shortcuts in Settings.

## Plugins

The plugin system extends music sources and playback control. See [Using Plugins](/en/plugins-usage) and [Plugin Development](/en/plugins/).

## External control

Optional HTTP and WebSocket APIs and a separate local MCP service let other programs or AI clients inspect and control playback. See the [HTTP API](/en/api), [WebSocket API](/en/socket), and [MCP interface](/en/mcp).
