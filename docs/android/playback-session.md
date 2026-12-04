# Android Playback Session

Android playback uses the unified interface documented in
[`docs/playback-interface.md`](../playback-interface.md). The native
`MusicPlayerService` remains the transport authority while the Vue playback
engine owns queue order and user intent.

Related source files:

- `frontend/src/playback/engine.ts`
- `frontend/src/playback/android.ts`
- `frontend/src/playback/types.ts`
- `vendor/tauri-plugin-music-notification/android/src/main/java/MusicNotificationPlugin.kt` (Tauri commands, bound to the service)
- `vendor/tauri-plugin-music-notification/android/src/main/java/MusicPlayerService.kt` (foreground service, notification, embedded server lifetime)
- `vendor/tauri-plugin-music-notification/android/src/main/java/com/plugin/music_notification/core/PlayerCore.kt` (queue, playback requests, engine ownership)
- `vendor/tauri-plugin-music-notification/android/src/main/java/com/plugin/music_notification/core/PlaybackEngine.kt` (engine interface and playback-state callback)
- `vendor/tauri-plugin-music-notification/android/src/main/java/com/plugin/music_notification/core/Media3PlaybackEngine.kt` (Media3 engine; reports playing/buffering transitions)
- `vendor/tauri-plugin-music-notification/android/src/main/java/com/plugin/music_notification/core/SessionStore.kt` (session persistence codec)
- `vendor/tauri-plugin-music-notification/guest-js/index.ts`

## Session Model

The plugin persists:

- the queue and current index
- the current song identity
- runtime status, position, and duration
- the native play mode

Kaulan songs are stored as stable `deviceId + songId` identities. Local files
use `localUri`, and temporary previews use `tempSongUrl`. Runtime HTTP URLs are
resolved immediately before native playback so a device address can change
without invalidating the persisted queue.

`getPlaybackSession()` is a one-shot recovery API. The frontend calls it during
initialization, after the webview becomes visible, or when an event references
a song missing from the frontend mirror. It is not polled on a timer.

## Event Flow

The service emits `playback:event` snapshots through Tauri on transitions and
every 250 ms while playing. Each snapshot contains:

- `reason`: `tick`, `transition`, or `error`
- native status: `idle`, `loading`, `playing`, `buffering`, `paused`, or `error`
- queue index and song ID
- position, duration, and sample time
- play mode

The Android backend converts the native snapshot to the shared
`PlaybackSnapshot` type. The engine applies it through the same path used by
the web backend. A separate frontend ticker interpolates visible position from
the latest snapshot timestamp.

`loading` covers source resolution and initial preparation. A prepared player
reports `buffering` when Media3 needs more media data and playback is still
requested. This can happen during startup, after a seek, or when the buffer
runs out mid-track. The app shows the buffering status and keeps Pause
available. The service reports `STATE_BUFFERING` with zero speed to Android's
media session, marks the notification ongoing, and holds elapsed time.
On Android 13 and later, the media controls show a spinner with a separate
Pause action.

Media3 resumes automatically once enough data arrives. If the connection
continues delivering data more slowly than playback consumes it, playback can
alternate between playing and buffering until the track has loaded. Pressing
Pause during a stall clears the play request and leaves the player paused
when the buffer refills.

```mermaid
sequenceDiagram
    participant UI as Vue UI
    participant Engine as playback/engine.ts
    participant Backend as playback/android.ts
    participant Plugin as music-notification-api
    participant Service as MusicPlayerService

    UI->>Engine: playSong(song, queue)
    Engine->>Backend: load(queue, index)
    Backend->>Plugin: setPlayingQueue(queue, mode)
    Backend->>Plugin: playTrackAtIndex(index, true)
    Plugin->>Service: Select and prepare track
    Service-->>Plugin: playback:event snapshots
    Plugin-->>Backend: onPlaybackEvent(snapshot)
    Backend-->>Engine: BackendEvent(snapshot)
    Engine-->>UI: Reactive song/status/time update
```

## Queue and Transport Authority

The frontend engine computes next and previous indices according to the active
play mode. The Android backend calls `playTrackAtIndex` without re-sending an
unchanged queue. The UI restores the native session's saved play mode at startup.
When a queue changes, the backend waits for native acceptance before selecting
an index. Overlapping requests complete these two steps in order.

Native completion advances inside
`MusicPlayerService`, because playback must continue while the webview is
backgrounded or destroyed; incoming snapshots reconcile the engine afterward.
Completion starts the selected track at position zero, including when a loop or
a single-song queue reuses the same player.

Queue refreshes, including LUFS updates, preserve the native track while it
loads or plays. The service finds that track in the updated queue by its
playback identity, so a stale frontend index cannot change the displayed song
after native auto-advance. If the refresh removes the active track, the service
releases it before reporting the replacement selection.

Seeking carries an explicit `autoPlay` option. The product default is to resume
after a seek, including lyric-line and progress-bar seeks. The plugin keeps
`seekAndPlay` only for compatibility.

## Artwork Restoration

Artwork follows the playback source type:

- `kaulan`: the service derives the cover endpoint from the resolved device API
  base and song ID.
- `local_raw`: the frontend supplies the localhost
  `/api/music/id/{id}/cover` endpoint; the service also derives it when an older
  queue omits it.
- `temporary`: the provider cover URL is carried with the queue entry when
  available.

Persisted optional strings are decoded carefully. JSON `null`, blank strings,
and the legacy literal string `"null"` are treated as absent. This prevents an
invalid artwork URL from blocking the valid fallback.

The webview retries a failed cover twice because its first request can race the
localhost server during Android startup. Confirmed missing artwork then stays
on the placeholder instead of retrying forever.

## Source Resolution

A local `content://` URI or absolute filesystem path is sent directly as
`local_raw`. A restored basename streams through the backend. When the entry
has no device ID, Kaulan sends the library's HTTP stream URL as its locator.

Before playing a `kaulan` entry, the service requests:

```text
GET http://localhost:2080/api/discovery/resolutions/{deviceId}
```

It builds the audio and cover URLs from the returned API base. An unresolved
entry is skipped without being removed from the queue.

## Plugin API Used by the Frontend

- `onPlaybackEvent(callback)`
- `getPlaybackSession()`
- `setPlayingQueue(queue, playMode)`
- `playTrackAtIndex(index, autoPlay, startAtMs?)`
- `play()` / `pause()` / `resume()` / `stop()`
- `seek(positionMs, { autoPlay })`
- `setPlayMode(playMode)`
- `setNormalizationConfig(config)`
- `pauseAfter(delayMs)`

## Testing

`frontend/src/playback/__tests__/conformance.test.ts` runs the same playback
scenarios against the web and Android backends. Android-specific assertions
cover native auto-advance, queue reuse, session restoration, and local artwork
metadata. The plugin session tests cover persisted JSON and artwork fallback
behavior.
