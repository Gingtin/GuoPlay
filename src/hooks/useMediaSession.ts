import { useCallback, useEffect, useRef } from "react";

type AndroidMediaBridge = {
  setKeepScreenOn?: (keep: boolean) => void;
  setPlaybackActive?: (playing: boolean) => void;
};

function getAndroidBridge(): AndroidMediaBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { __GUOPLAY_ANDROID__?: AndroidMediaBridge }).__GUOPLAY_ANDROID__;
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

/**
 * 统一封装系统媒体会话控制（navigator.mediaSession）、屏幕常亮与 Android 音频焦点监听。
 * 在不支持的 WebView/浏览器环境下自动平滑降级。
 */
export function useMediaSession(opts: MediaSessionOptions) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const lastPositionSyncRef = useRef(0);
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);

  const isPlaying = opts.active && !opts.paused;

  // 1. Android 屏幕常亮 & 音频焦点 + 桌面端 WakeLock 渐进兜底
  useEffect(() => {
    const bridge = getAndroidBridge();
    try {
      bridge?.setKeepScreenOn?.(isPlaying);
      bridge?.setPlaybackActive?.(isPlaying);
    } catch { /* ignore */ }

    let disposed = false;
    if (isPlaying && !bridge && typeof navigator !== "undefined" && "wakeLock" in navigator) {
      const wl = (navigator as unknown as { wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock;
      wl?.request("screen")
        .then((sentinel) => {
          if (disposed) {
            void sentinel.release().catch(() => {});
          } else {
            wakeLockRef.current = sentinel;
          }
        })
        .catch(() => { /* ignore */ });
    } else if (!isPlaying && wakeLockRef.current) {
      const current = wakeLockRef.current;
      wakeLockRef.current = null;
      void current.release().catch(() => {});
    }

    return () => {
      disposed = true;
      if (wakeLockRef.current) {
        const current = wakeLockRef.current;
        wakeLockRef.current = null;
        void current.release().catch(() => {});
      }
    };
  }, [isPlaying]);

  // 卸载时确保释放 Android 屏幕常亮与音频焦点
  useEffect(() => () => {
    const bridge = getAndroidBridge();
    try {
      bridge?.setKeepScreenOn?.(false);
      bridge?.setPlaybackActive?.(false);
    } catch { /* ignore */ }
  }, []);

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
      try { ms.playbackState = "none"; } catch { /* ignore */ }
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
