# Companion video

Companion video lets you watch a local video synchronized to the track playing in SPlayer-Next. The video is muted, and the original audio track drives playback, quality settings, time display and lyrics.

## Prepare your files

Place a local audio file and its corresponding video in the same directory with the same filename stem. Supported video containers are MP4, MKV and WebM. CUE-sheet segments are currently excluded.

```text
Music/
  Example Song.flac
  Example Song.mp4
```

The video must contain audio that can be matched to the track, and its video codec must be playable by the application's Electron renderer. Different edits, intros, outros and cuts may produce partial matches.

## Watch and synchronize

1. Play the local audio file and expand the full player.
2. Select the **Companion video** button when it appears.
3. Wait for the audio matcher to prepare the timeline. The matched video opens in the player.
4. Play, pause or seek normally. Bright sections in the progress bar mark synchronized video, and dimmer sections represent video extended between or near matches.
5. Use the player's video toggle to return to album artwork. Use **Re-sync video** in the toolbar menu to refresh a match.

Automatic framing, ambient lighting, lyric captions and the compact queue adapt to video playback. Synchronization and framing results are cached locally to speed up repeated use.

## Troubleshooting

- If the button is missing, check that the track is local, the filenames and directory match, and playback has loaded.
- If no matching sections are found, check that the video includes the same recording as the audio track.
- If the video will not play, try a compatible video encoding (for example, an MP4 with H.264 video if supported by your build).
- If you replace or edit the files, reopen the player or run **Re-sync video**. The cache tracks file changes.
- **Settings → Local & Cache** includes video synchronization cache controls.

See the [user guide](/en/guide) for lyric and player settings.
