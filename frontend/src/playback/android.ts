import type { LibrarySourceGroup } from "@/types/library";
import type { MusicInfo } from "@/types/music";
import { isLocalhostApiBase } from "@/utils/platform";
import { resolveSourceApiBase } from "@/utils/api";
import { normalizeChannelVolume } from "@/utils/storage";
import { loadStoredQueue, resolveQueueState } from "@/playback/shared";
import type {
  BackendEvent,
  LoadOptions,
  NormalizationConfigPayload,
  PlaybackBackend,
  PlaybackSnapshot,
  PlayMode,
  SnapshotReason,
} from "@/playback/types";
import type {
  NativePlaybackStatus,
  PlaybackSession,
  PlaybackSnapshotEvent,
  PlayMode as NativePlayMode,
  PlayingQueue,
  QueueSong,
} from "music-notification-api";

export interface AndroidBackendOptions {
  sourceGroups: () => LibrarySourceGroup[];
}

type PluginApi = typeof import("music-notification-api");

let pluginApiPromise: Promise<PluginApi> | null = null;

const loadPluginApi = (): Promise<PluginApi> => {
  if (pluginApiPromise === null) {
    pluginApiPromise = import("music-notification-api");
  }
  return pluginApiPromise;
};

/**
 * Android backend: the native MusicPlayerService is the transport authority
 * and pushes snapshots over the plugin event stream (transitions + 250 ms
 * ticks). No polling. The backend keeps a MusicInfo mirror of the native
 * queue so snapshot events resolve instantly; an unknown song id triggers a
 * one-shot full session resync.
 */
export function createAndroidBackend(
  options: AndroidBackendOptions,
): PlaybackBackend {
  const listeners = new Set<(event: BackendEvent) => void>();
  let unlistenEvents: (() => void) | null = null;
  let sessionQueue: MusicInfo[] = [];
  let sessionPlayMode: PlayMode = "sequential";
  let lastPushedKey: string | null = null;
  let lastEmittedSnapshot: PlaybackSnapshot | null = null;
  let queueCommands = Promise.resolve();
  let queueWriteInProgress = false;
  let queueRevision = 0;
  let disposed = false;

  const getSourceGroups = () => options.sourceGroups();

  const runQueueCommand = (command: () => Promise<void>) => {
    // Each selection index belongs to the queue accepted by the same command.
    const result = queueCommands.then(command);
    queueCommands = result.catch(() => {});
    return result;
  };

  const emit = (event: BackendEvent) => {
    if (event.type === "snapshot") {
      lastEmittedSnapshot = event.snapshot;
    }
    listeners.forEach((listener) => listener(event));
  };

  // Native "kaulan" tracks resolve playback through the device-id map
  // (/api/discovery/resolutions/{id}), which requires a non-blank id. Songs
  // restored from storage (collections, persisted queue) store "" for the
  // local device, so backfill the owning source group's id at queue-build time.
  const resolveQueueDeviceId = (song: MusicInfo): string | null => {
    if (song.device_id?.trim()) {
      return song.device_id;
    }
    const apiBase = resolveSourceApiBase(song.source_key);
    // `|| null` (not `?? null`) so a still-loading group's blank device_id
    // becomes null instead of an unresolvable "" in the native queue.
    const groupDeviceId = getSourceGroups().find(
      (group) => group.apiBase === apiBase,
    )?.device_id;
    return groupDeviceId?.trim() || null;
  };

  const usesRawPlaybackPath = (song: MusicInfo): boolean => {
    const sourceApiBase = resolveSourceApiBase(song.source_key);
    // Only a content URI or an absolute path is directly openable by the
    // native MediaPlayer. Songs restored from storage carry just a basename
    // (see songRestore.buildRestoredSong), which must fall back to the
    // "kaulan" HTTP stream instead of failing with ENOENT.
    const isRawLocator =
      /^content:\/\//i.test(song.path) || song.path.startsWith("/");
    return isLocalhostApiBase(sourceApiBase) && isRawLocator;
  };

  const buildCoverUrl = (song: MusicInfo): string | null =>
    song.id > 0
      ? `${resolveSourceApiBase(song.source_key)}/music/id/${song.id}/cover`
      : null;

  const toQueueSong = (song: MusicInfo): QueueSong => {
    const rawPath = usesRawPlaybackPath(song);
    const temporary = !!song.source || (!!song.is_temporary && song.id <= 0);
    const deviceId = temporary || rawPath ? null : resolveQueueDeviceId(song);
    const sourceKind = temporary
      ? "temporary"
      : rawPath || !deviceId
        ? "local_raw"
        : "kaulan";
    const tempSongUrl =
      sourceKind === "temporary"
        ? (song.stream_url ??
          `${resolveSourceApiBase(song.source_key)}/music/id/${song.id}`)
        : null;
    return {
      id: song.id,
      name: song.name,
      deviceId,
      sourceKind,
      // Restored entries without a device id can use the library's HTTP stream.
      localUri:
        sourceKind === "local_raw"
          ? rawPath
            ? song.path
            : `${resolveSourceApiBase(song.source_key)}/music/id/${song.id}`
          : null,
      tempSongUrl,
      lufs: song.lufs,
      coverUrl:
        sourceKind !== "kaulan" ? song.cover_url || buildCoverUrl(song) : null,
    };
  };

  // Convert the native source-specific queue shape back to frontend metadata.
  const androidSongToMusicInfo = (song: QueueSong): MusicInfo => {
    const nativeCoverUrl =
      song.coverUrl && song.coverUrl.trim().toLowerCase() !== "null"
        ? song.coverUrl
        : null;
    const deviceId = song.deviceId ?? "";
    const sourceKey =
      song.sourceKind === "kaulan"
        ? (getSourceGroups().find((group) => group.device_id === deviceId)
            ?.apiBase ?? null)
        : null;
    const kaulanUrl =
      sourceKey === null ? null : `${sourceKey}/music/id/${song.id}`;
    const path =
      song.sourceKind === "local_raw"
        ? (song.localUri ?? "")
        : song.sourceKind === "temporary"
          ? (song.tempSongUrl ?? "")
          : (kaulanUrl ?? "");
    return {
      id: song.id,
      name: song.name,
      path,
      lufs: song.lufs,
      device_id: deviceId,
      stream_url:
        song.sourceKind === "local_raw"
          ? (song.localUri ?? null)
          : song.sourceKind === "temporary"
            ? (song.tempSongUrl ?? null)
            : kaulanUrl,
      cover_url:
        nativeCoverUrl ??
        (sourceKey === null ? null : `${sourceKey}/music/id/${song.id}/cover`),
      source_key: sourceKey,
      is_temporary: song.sourceKind === "temporary",
    };
  };

  const snapshotFromSession = (
    session: PlaybackSession,
    positionAtMs: number,
    queueOverride?: MusicInfo[],
  ): PlaybackSnapshot => {
    const songs =
      queueOverride ?? session.queue.songs.map(androidSongToMusicInfo);
    const nativeIndex = session.queue.currentIndex ?? -1;
    const resolved =
      !queueOverride && songs[nativeIndex]
        ? { currentSong: songs[nativeIndex], currentIndex: nativeIndex }
        : resolveQueueState(songs, null, session.currentSongId, nativeIndex);
    const runtime = session.runtime;
    const status: NativePlaybackStatus =
      runtime.status ??
      (runtime.isPlaying
        ? "playing"
        : resolved.currentSong
          ? "paused"
          : "idle");
    return {
      status,
      song: resolved.currentSong,
      positionSec: runtime.positionMs / 1000,
      positionAtMs,
      durationSec: runtime.durationMs / 1000,
      currentIndex: resolved.currentIndex,
      playMode: (session.playMode as PlayMode) ?? "sequential",
      queue: songs,
    };
  };

  // A native session holding exactly one invalid song (id <= 0) is a
  // degenerate placeholder; rebuild state from the localStorage copy instead.
  const resyncSession = async (reason: SnapshotReason): Promise<void> => {
    const plugin = await loadPluginApi();
    if (queueWriteInProgress) return;
    const revision = queueRevision;
    const session = await plugin.getPlaybackSession();
    if (disposed || revision !== queueRevision) return;

    const converted = session.queue.songs.map(androidSongToMusicInfo);
    const shouldRecoverFromStorage =
      converted.length === 1 && converted[0]?.id <= 0;
    let queueOverride: MusicInfo[] | undefined;
    if (shouldRecoverFromStorage) {
      const stored = loadStoredQueue(getSourceGroups());
      if (stored) {
        const recovered = resolveQueueState(
          stored.queue,
          stored.currentDeviceId,
          stored.currentSongId ?? session.currentSongId,
          session.queue.currentIndex,
        );
        queueOverride = recovered.queue;
      }
    }

    const snapshot = snapshotFromSession(session, Date.now(), queueOverride);
    sessionQueue = snapshot.queue ?? [];
    sessionPlayMode = snapshot.playMode;
    lastPushedKey = null;
    emit({ type: "snapshot", snapshot, reason });
  };

  const handleSnapshotEvent = async (event: PlaybackSnapshotEvent) => {
    if (disposed) return;

    // Resolve the song from the mirror; a song id we don't know means the
    // native queue changed outside a push (restore, older session) — do one
    // full resync instead of guessing.
    const mirrored = sessionQueue[event.index] ?? null;
    if (
      event.index >= 0 &&
      (!mirrored || (event.songId !== null && mirrored.id !== event.songId))
    ) {
      try {
        await resyncSession("restore");
      } catch (error) {
        console.warn(
          "[playback/android] resync after unknown song failed",
          error,
        );
      }
      return;
    }

    const mode = (event.playMode as PlayMode) ?? sessionPlayMode;
    sessionPlayMode = mode;
    const snapshot: PlaybackSnapshot = {
      status: event.status,
      song: mirrored,
      positionSec: event.positionMs / 1000,
      positionAtMs: event.positionAtMs,
      durationSec: event.durationMs / 1000,
      currentIndex: event.index,
      playMode: mode,
    };
    emit({
      type: "snapshot",
      snapshot,
      reason:
        event.reason === "tick"
          ? "tick"
          : event.reason === "error"
            ? "error"
            : "transition",
    });
  };

  const pushNativeQueue = async (
    plugin: PluginApi,
    queue: MusicInfo[],
    index: number,
    force = false,
  ): Promise<void> => {
    const songs = queue.map(toQueueSong);
    const mode = sessionPlayMode;
    const key = JSON.stringify([songs, mode]);
    if (!force && key === lastPushedKey) return;

    const previousQueue = sessionQueue;
    const payload: PlayingQueue = {
      songs,
      currentIndex: index >= 0 ? index : null,
    };
    sessionQueue = queue;
    queueWriteInProgress = true;
    queueRevision++;
    try {
      const result = await plugin.setPlayingQueue(
        payload,
        mode as NativePlayMode,
      );
      if (!result.success)
        throw new Error(result.message || "Could not replace Android queue");
      lastPushedKey = key;
    } catch (error) {
      sessionQueue = previousQueue;
      lastPushedKey = null;
      throw error;
    } finally {
      queueWriteInProgress = false;
    }
  };

  const playIndex = async (
    plugin: PluginApi,
    index: number,
    options?: LoadOptions,
  ) => {
    const startMs =
      options?.startAtSec === undefined
        ? undefined
        : Math.max(0, Math.floor(options.startAtSec * 1000));
    const result = await plugin.playTrackAtIndex(
      index,
      options?.playWhenReady ?? true,
      startMs,
    );
    if (!result.success)
      throw new Error(result.message || "Could not select Android track");
  };

  const backend: PlaybackBackend = {
    kind: "android",

    init: async () => {
      const plugin = await loadPluginApi();
      if (!unlistenEvents) {
        unlistenEvents = await plugin.onPlaybackEvent((event) => {
          void handleSnapshotEvent(event).catch((error) => {
            console.warn("[playback/android] snapshot handling failed", error);
          });
        });
      }
      await resyncSession("init");
      return (
        lastEmittedSnapshot ?? {
          status: "idle" as NativePlaybackStatus,
          song: null,
          positionSec: 0,
          positionAtMs: Date.now(),
          durationSec: 0,
          currentIndex: -1,
          playMode: sessionPlayMode,
        }
      );
    },

    getSession: async () => {
      await queueCommands;
      await resyncSession("restore");
      if (!lastEmittedSnapshot) {
        throw new Error("Android session resync produced no snapshot");
      }
      return lastEmittedSnapshot;
    },

    load: (queue, index, loadOptions) =>
      runQueueCommand(async () => {
        const plugin = await loadPluginApi();
        await pushNativeQueue(plugin, queue, index);
        await playIndex(plugin, index, loadOptions);
      }),

    play: async () => {
      const plugin = await loadPluginApi();
      await plugin.resume();
    },

    pause: async () => {
      const plugin = await loadPluginApi();
      await plugin.pause();
    },

    seek: async (positionSec, seekOptions) => {
      const playWhenReady = seekOptions?.playWhenReady ?? true;
      const plugin = await loadPluginApi();
      await plugin.seek(Math.max(0, Math.floor(positionSec * 1000)), {
        autoPlay: playWhenReady,
      });
    },

    skipTo: (index, loadOptions) =>
      runQueueCommand(async () => {
        const plugin = await loadPluginApi();
        await pushNativeQueue(plugin, sessionQueue, index);
        await playIndex(plugin, index, loadOptions);
      }),

    setPlayMode: (mode) =>
      runQueueCommand(async () => {
        const plugin = await loadPluginApi();
        const result = await plugin.setPlayMode(mode as NativePlayMode);
        if (!result.success) throw new Error("Could not set Android play mode");
        sessionPlayMode = mode;
      }),

    syncQueue: (queue, currentIndexValue) =>
      runQueueCommand(async () => {
        const plugin = await loadPluginApi();
        await pushNativeQueue(plugin, queue, currentIndexValue, true);
      }),

    setVolume: async (volume) => {
      const plugin = await loadPluginApi();
      await plugin.setVolume({ volume: Math.min(1, Math.max(0, volume)) });
    },

    syncNormalizationConfig: async (config: NormalizationConfigPayload) => {
      const plugin = await loadPluginApi();
      await plugin.setNormalizationConfig({
        mode: config.mode,
        manualVolume: Math.min(1, Math.max(0, config.manualVolume)),
        fixedLufs: config.fixedLufs,
        lufsPrecacheCount: config.lufsPrecacheCount,
        leftChannelVolume: normalizeChannelVolume(config.leftChannelVolume),
        rightChannelVolume: normalizeChannelVolume(config.rightChannelVolume),
      });
    },

    pauseAfter: async (delayMs) => {
      const plugin = await loadPluginApi();
      await plugin.pauseAfter(Math.max(0, Math.floor(delayMs)));
    },

    clearPlaybackState: () =>
      runQueueCommand(async () => {
        const plugin = await loadPluginApi();
        await plugin.stop();
        await pushNativeQueue(plugin, [], -1, true);
      }),

    on: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose: () => {
      disposed = true;
      listeners.clear();
      unlistenEvents?.();
      unlistenEvents = null;
    },
  };

  return backend;
}
