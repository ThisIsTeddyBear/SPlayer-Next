# SPlayer Next Privacy Policy

**Version: v2.0**

**Effective with the 2.0.0 release**

**Last updated: December 27, 2026**

This policy explains how SPlayer Next processes, stores, and protects information when you install and use the application. By using the software, you acknowledge this policy.

## 1. Principles

1. **Data minimization:** Only data needed to provide features, protect the application, and preserve your settings is processed.
2. **Local first:** Library metadata, playback history, and preferences remain on your device by default.
3. **Transparency and control:** Local data and optional integrations remain under your control.

## 2. Information processed

### 2.1 Information you provide

- **Third-party credentials:** Server URLs, usernames, passwords, tokens, or API keys entered for services such as Subsonic, Navidrome, Jellyfin, Emby, Last.fm, or a configured AI model. Sensitive credentials require operating-system secure storage for persistence. Saving encrypted secrets fails if secure storage is unavailable or if Linux selects the insecure `basic_text` backend. Credentials are not sent to a server controlled by the developers.
- **Preferences:** Language, theme, shortcuts, audio output, and other settings.

### 2.2 Local runtime and cache data

- Selected music folders, audio metadata, local playlists, lyric caches, and cover thumbnails.
- Successful music recognition results, including song metadata and recognition time, are stored in a local history of up to 500 songs.
- Auto DJ uses audio analysis results, cue information and queue tracks. Saved DJ sets remain on the device in renderer storage. Local companion video matching stores synchronization and framing results in a local cache.
- Local diagnostic logs. They are not uploaded automatically; you must explicitly provide them when requesting support.

## 3. Purpose

The software processes this information to play and organize media, restore your configuration, and maintain local security and stability. It does not use your data for advertising, profiling, or marketing, and does not sell or rent it.

## 4. Third-party services and extensions

1. **Self-hosted media servers:** Traffic is sent directly from your client to the configured server. You and the server operator are responsible for its security and privacy.
2. **Plugins and source extensions:** The optional plugin market performs automated checks and maintainer review, but this is not a complete security audit or endorsement. Community plugins can make their own network requests and process data. Review their source, permissions, and origin before use.
3. **Discord, Last.fm, and similar integrations:** When enabled, the app communicates with the relevant local IPC endpoint or official API. Their own terms and privacy policies apply.
4. **Music recognition:** When recognition is requested, supported audio capture is used to generate an audio signature locally. The signature, locale and session identifiers are submitted to Shazam's matching service. Returned song details and associated artwork may be retrieved and stored in recognition history.
5. **Metadata and artwork lookup:** Artist names, song/album search terms or metadata identifiers may be sent to providers such as Spotify and Apple when artwork or tag lookup is used. Provider responses and artwork may be cached locally.

## 5. Storage, retention, and protection

Most data remains in the application's local data directory until you clear it or remove the application data. Sensitive credentials use operating-system secure storage, and plaintext fallback is disabled. Network features prefer HTTPS/TLS when the destination supports it.

No system can guarantee absolute security. Protect your device and third-party accounts accordingly.

## 6. Your controls

You can inspect local databases and configuration, update preferences and server connections, clear selected caches, remove recognized songs or clear recognition history, delete saved DJ sets, or delete the entire application data directory. Uninstalling the executable may not remove the data directory automatically.

## 7. Children

SPlayer Next is a general-purpose tool and is not designed to collect information from children. Minors should review this policy and use the software with a guardian.

## 8. Policy updates

Updates are published on the official documentation site and may also be mentioned in release notes or in the application. The date above indicates when the latest revision takes effect.

## 9. Contact

- [GitHub Issues](https://github.com/ThisIsTeddyBear/SPlayer-Next/issues)
- The contact email published in the official GitHub repository and developer profile
