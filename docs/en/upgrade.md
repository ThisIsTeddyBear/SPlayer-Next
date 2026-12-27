# Upgrade to SPlayer-Next 2.0

This guide covers moving from the TEDDY-maintained 1.0.0 release or a later development build to 2.0.0.

## Before upgrading

1. Finish any downloads or library scans, then quit SPlayer-Next completely.
2. Back up your application data directory, preferably including the entire Electron user-data folder. Local library indexes, playlists, settings, history, cache and plugins live primarily under its `app-data` directory. The queue and some renderer preferences also use browser storage.
3. Back up the original audio files separately, especially if you use metadata editing.
4. Keep the old package until the new version has been tested.

Installed builds use Electron's user-data directory. Portable Windows builds keep it in the `UserData` folder next to the executable. Copy the portable folder with the application closed.

The settings export option is useful for preferences. A full folder backup also preserves database files, renderer storage and other local data. Keep backups private because they may contain personal information and encrypted credentials tied to your operating-system account.

## Install 2.0.0

Once it is published, download the correct package from [GitHub Releases](https://github.com/ThisIsTeddyBear/SPlayer-Next/releases/tag/v2.0.0).

- **Windows installer:** run the matching setup package over the existing installation. The release uses the same installer identity as 1.0.0.
- **Windows portable:** replace the executable in the same directory as the existing `UserData` folder after making a backup.
- **macOS:** replace the application in Applications with the matching Intel or Apple Silicon build. See the [macOS installation help](/en/troubleshooting/macos-damaged) if required.
- **Linux:** update with the appropriate package for your distribution, or replace your AppImage.

Launch the application and allow any database migration to finish. Verify your library, playlists, streaming connections, volume/device settings and lyric preferences.

## Changes to settings and behavior

- **Appearance:** Follow Playing Song is enabled by default. Disable it under Appearance to return to your saved theme. The former Global Tint setting has been removed.
- **Lyrics:** local sidecars, embedded lyrics, local TTML library and connected-server lyrics are supported. Configure lyric format order in Settings → Lyrics.
- **Audio quality:** Hi-Res, Lossless, HQ, SQ, LQ and Unknown are classified from available source metadata. Actual output and bit-perfect status are displayed separately.
- **Auto DJ:** the dedicated mixing engine changes playback timing and output. Turn it off for conventional playback and bit-perfect listening.
- **Streaming and Last.fm:** saving secrets requires OS-backed secure storage. If an older credential cannot be decrypted, unlock or configure your keychain and sign in again.
- **External control:** HTTP and WebSocket clients need the access token configured in the external API settings. See the [HTTP](/en/api) and [WebSocket](/en/socket) guides.

## Recovering from a failed upgrade

If a serious problem remains after restarting the app, report the version, operating system, architecture, reproduction steps and relevant redacted logs on [GitHub Issues](https://github.com/ThisIsTeddyBear/SPlayer-Next/issues).

When returning to the earlier release, close the application, preserve the new data folder for diagnosis, reinstall the old package and restore the complete pre-upgrade backup. Database migrations and settings changes may be incompatible with the older release.

See [Download](/en/download) for installation guidance and [Debug Mode and Errors](/en/troubleshooting/debug) for diagnostic steps.
