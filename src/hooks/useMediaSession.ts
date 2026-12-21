import { useCallback, useEffect, useRef } from "react";

type AndroidMediaBridge = {
  setKeepScreenOn?: (keep: boolean) => void;
  setPlaybackActive?: (playing: boolean) => void;
};

function getAndroidBridge(): AndroidMediaBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { __GUOPLAY_ANDROID__?: AndroidMediaBridge }).__GUOPLAY_ANDROID__;
}

let keepScreenOnOwners = 0;
function acquireKeepScreenOn(): () => void {
  keepScreenOnOwners += 1;
  if (keepScreenOnOwners === 1) {
    try { getAndroidBridge()?.setKeepScreenOn?.(true); } catch { /* ignore */ }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    keepScreenOnOwners = Math.max(0, keepScreenOnOwners - 1);
    if (keepScreenOnOwners === 0) {
      try { getAndroidBridge()?.setKeepScreenOn?.(false); } catch { /* ignore */ }
    }
  };
}

export type MediaSessionOptions = {
  active: boolean;
  title: string;
  episodeLabel?: string;
  poster?: string;
  paused: boolean;
  duration: number;
  playbackRate: number;
  getCurrentTime: () => number;
  onPlay: () => void;
  onPause: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onSeekTo: (target: number) => void;
};

/** 清理系统媒体会话元数据与播放状态（用于切空间或退出播放时防隐私残留）。 */
export function clearMediaSession(): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  try { ms.metadata = null; } catch { /* ignore */ }
  try { ms.playbackState = "none"; } catch { /* ignore */ }
}

/**
 * 统一封装系统媒体会话控制（navigator.mediaSession）、屏幕常亮与 Android 音频焦点监听。
 * 在不支持的 WebView/浏览器环境下自动平滑降级。
 */
export function useMediaSession(opts: MediaSessionOptions) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const lastPositionSyncRef = useRef(0);
  type WakeLockHandle = {
    release: () => Promise<void>;
    addEventListener?: (type: "release", listener: () => void) => void;
    removeEventListener?: (type: "release", listener: () => void) => void;
  };
  const wakeLockRef = useRef<WakeLockHandle | null>(null);

  const isPlaying = opts.active && !opts.paused;

  // 1. Android 屏幕常亮 + 桌面端 WakeLock 渐进兜底（音频焦点由 WebView Chromium 原生管理，避免与宿主互抢）
  useEffect(() => {
    const releaseScreen = isPlaying ? acquireKeepScreenOn() : null;
    let disposed = false;
    let requesting = false;
    let cleanupSentinelListener: (() => void) | null = null;
    const bridge = getAndroidBridge();

    const releaseWakeLock = () => {
      cleanupSentinelListener?.();
      cleanupSentinelListener = null;
      const current = wakeLockRef.current;
      if (!current) return;
      wakeLockRef.current = null;
      void current.release().catch(() => {});
    };

    const requestWakeLock = () => {
      if (disposed || !isPlaying || bridge || wakeLockRef.current || requesting) return;
      if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
      const wl = (navigator as unknown as { wakeLock?: { request: (type: "screen") => Promise<WakeLockHandle> } }).wakeLock;
      if (!wl) return;
      requesting = true;
      wl.request("screen")
        .then((sentinel) => {
          requesting = false;
          if (disposed || !isPlaying || document.hidden) {
            void sentinel.release().catch(() => {});
            return;
          }
          const onSentinelRelease = () => {
            if (wakeLockRef.current === sentinel) {
              wakeLockRef.current = null;
            }
            cleanupSentinelListener?.();
            cleanupSentinelListener = null;
          };
          sentinel.addEventListener?.("release", onSentinelRelease);
          cleanupSentinelListener = () => {
            sentinel.removeEventListener?.("release", onSentinelRelease);
          };
          wakeLockRef.current = sentinel;
        })
        .catch(() => {
          requesting = false;
        });
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        releaseWakeLock();
      } else if (isPlaying && !getAndroidBridge()) {
        requestWakeLock();
      }
    };

    if (isPlaying) {
      requestWakeLock();
      document.addEventListener("visibilitychange", onVisibilityChange);
    } else {
      releaseWakeLock();
    }

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      releaseScreen?.();
      releaseWakeLock();
    };
  }, [isPlaying]);

  // 2. 监听 Android 音频焦点丢失事件自动暂停
  useEffect(() => {
    if (!opts.active || typeof window === "undefined") return undefined;
    const onFocusLost = () => {
      optsRef.current.onPause();
    };
    window.addEventListener("guoplay:audio-focus-lost", onFocusLost);
    return () => window.removeEventListener("guoplay:audio-focus-lost", onFocusLost);
  }, [opts.active]);

  // 3. 同步系统 MediaSession 元数据与播放状态
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return undefined;
    const ms = navigator.mediaSession;
    if (!opts.active) {
      clearMediaSession();
      return undefined;
    }

    try {
      if (typeof MediaMetadata !== "undefined") {
        ms.metadata = new MediaMetadata({
          title: opts.title || "GuoPlay 短剧",
          artist: opts.episodeLabel || "果果播放器",
          album: "GuoPlay",
          artwork: opts.poster ? [{ src: opts.poster }] : [],
        });
      }
      ms.playbackState = opts.paused ? "paused" : "playing";
    } catch { /* ignore */ }
    return undefined;
  }, [opts.active, opts.title, opts.episodeLabel, opts.poster, opts.paused]);

  // 4. 注册播放/暂停/上下集/拖动动作处理器
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return undefined;
    const ms = navigator.mediaSession;
    const safeSet = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { ms.setActionHandler(action, handler); } catch { /* ignore unsupported */ }
    };

    if (!opts.active) {
      safeSet("play", null);
      safeSet("pause", null);
      safeSet("previoustrack", null);
      safeSet("nexttrack", null);
      safeSet("seekto", null);
      return undefined;
    }

    safeSet("play", () => optsRef.current.onPlay());
    safeSet("pause", () => optsRef.current.onPause());
    safeSet("previoustrack", () => optsRef.current.onPrev?.());
    safeSet("nexttrack", () => optsRef.current.onNext?.());
    safeSet("seekto", (details) => {
      if (typeof details.seekTime === "number" && Number.isFinite(details.seekTime)) {
        optsRef.current.onSeekTo(Math.max(0, details.seekTime));
      }
    });

    return () => {
      safeSet("play", null);
      safeSet("pause", null);
      safeSet("previoustrack", null);
      safeSet("nexttrack", null);
      safeSet("seekto", null);
    };
  }, [opts.active]);

  // 5. 节流同步播放进度给系统媒体卡片
  const syncPosition = useCallback((timeSec: number, durSec?: number) => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    if (!optsRef.current.active || typeof ms.setPositionState !== "function") return;
    const now = Date.now();
    if (now - lastPositionSyncRef.current < 1000) return;
    const duration = durSec ?? optsRef.current.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const position = Math.max(0, Math.min(duration, Number.isFinite(timeSec) ? timeSec : 0));
    lastPositionSyncRef.current = now;
    try {
      ms.setPositionState({
        duration,
        playbackRate: optsRef.current.playbackRate || 1,
        position,
      });
    } catch { /* ignore */ }
  }, []);

  return { syncPosition };
}
