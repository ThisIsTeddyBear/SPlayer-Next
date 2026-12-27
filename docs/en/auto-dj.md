# Auto DJ

Auto DJ creates continuous mixes from the playback queue. It analyzes available audio, ranks upcoming tracks, prepares suitable cue points, and mixes into the next track using the native audio engine.

## Start a mix

1. Add several playable tracks to the queue and start playback. A queue of local audio files is a good starting point.
2. Open the expanded player and select **Auto DJ** in the player toolbar.
3. Turn on **Enable Auto DJ**. Allow time for audio analysis and next-track preparation.
4. Select a mixing mode and track length. Leave the transition length on **Auto** for a first session.
5. When the next track is ready, let the transition occur automatically or choose **Mix now** while playback is running.

The panel displays the current track's BPM and key, upcoming track, compatibility scores, predicted cue positions, preparation state and transition progress when available.

## Mixing options

| Mode            | Use                                |
| --------------- | ---------------------------------- |
| Smart Mix       | General-purpose balanced selection |
| Party           | Prioritizes a lively mix           |
| Chill           | Favors a calmer flow               |
| Energy Build-up | Progresses toward higher energy    |
| Discovery       | Encourages variety in the queue    |

**Track length** controls how much of each track is played. Full Track aims for the outro, Smart Cut looks for a suitable earlier exit, and Quick Mix plays shorter sections.

**Beat matching** adjusts the incoming tempo within a limited range (up to ±5%) while preserving pitch. **Harmonic mixing** favors Camelot-compatible musical keys. **Energy progression** lets you build up or wind down. Transition length can be chosen in bars or determined automatically.

Choose **Lock next track** to override automatic selection with a track from the queue. Unlock it to allow automatic ranking again.

## Session history

The Auto DJ panel includes the current session history. Select **Save set on this device** to store it locally. You can replay a saved set as a new queue or delete it. The current session keeps up to 500 tracks.

## Audio output and troubleshooting

- Auto DJ mixes audio through a dedicated engine. Bit-perfect status is inactive during mixing. Disable Auto DJ to return to ordinary playback and use exclusive or bit-perfect output.
- Analysis requires access to playable audio. Network availability, provider restrictions and format compatibility can affect preparation. Keep the queue populated with accessible tracks.
- If tempo, key, or cue analysis is incomplete, the transition planner can select crossfade, gapless or standard playback instead of a beat-matched mix.
- If **Mix now** is disabled, wait for preparation to finish and resume playback if paused.
- To stop mixing, turn off **Enable Auto DJ**. The usual player controls are available again.

See [Playing music](/en/guide#playing-music) for regular playback and output quality information.
