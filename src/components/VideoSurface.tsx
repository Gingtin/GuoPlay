import React, { useEffect, useImperativeHandle, useRef, forwardRef, useState } from "react";
import type HlsType from "hls.js";
import { isLocalMedia, isPlaylistUrl, isSegmentUrl, mediaUrl, platform } from "../api";
import { useStore } from "../store";
import { playbackProgressStore } from "../playbackStore";
import { mediaResource, observeHls, usePlayerDiagnostics } from "../playbackDiagnostics";
import { usePlaybackActivity } from "../usePlaybackActivity";
import { detectActiveBackend, getPlaybackCapabilities, type PlaybackEngineHandle } from "../player/types";
import {
  acquireMedia3Session,
  enterMedia3Pip,
  getMedia3Bridge,
  isMedia3SessionOwner,
  releaseMedia3Session,
  resolveMedia3Url,
  subscribeMedia3Events,
  syncMedia3Bounds,
} from "../player/Media3Backend";

let nextMedia3OwnerId = 0;

let hlsModulePromise: Promise<typeof HlsType> | null = null;
function loadHls(): Promise<typeof HlsType> {
  if (!hlsModulePromise) {
    hlsModulePromise = import("hls.js").then((m) => m.default);
  }
  return hlsModulePromise;
}

function syncStageElementBounds(ownerId: number, el: HTMLElement | null, active: boolean): void {
  if (!el || !active) {
    syncMedia3Bounds(ownerId, 0, 0, 0, 0, false);
    return;
  }
  const r = el.getBoundingClientRect();
  let clipLeft = 0;
  let clipTop = 0;
  let clipRight = window.innerWidth;
  let clipBottom = window.innerHeight;
  const scrollParent = el.closest(".fs-immersive, .fs-landscape") ? null : el.closest(".scroll-y");
  if (scrollParent) {
    const sr = scrollParent.getBoundingClientRect();
    clipLeft = Math.max(clipLeft, sr.left);
    clipTop = Math.max(clipTop, sr.top);
    clipRight = Math.min(clipRight, sr.right);
    clipBottom = Math.min(clipBottom, sr.bottom);
  }
  const visW = Math.min(r.right, clipRight) - Math.max(r.left, clipLeft);
  const visH = Math.min(r.bottom, clipBottom) - Math.max(r.top, clipTop);
  const visible = r.width > 0 && r.height > 0 && visW > 0.5 && visH > 0.5;
  syncMedia3Bounds(ownerId, r.left, r.top, r.width, r.height, visible);
}

export type VideoHandle = PlaybackEngineHandle;

type Props = {
  src: string;
  poster?: string;
  autoPlay?: boolean;
  active?: boolean;
  diagnosticContext?: Record<string, unknown>;
  muted?: boolean;
  loop?: boolean;
  fit?: "contain" | "cover";
  /** 缩放倍率与平移偏移（用于移动端竖屏下双指缩放横屏视频） */
  scale?: number;
  panX?: number;
  panY?: number;
  isGesturing?: boolean;
  /** 换源后重新套用，避免切集时音量/倍速被浏览器重置 */
  volume?: number;
  rate?: number;
  onTime?: (t: number) => void;
  onDuration?: (d: number) => void;
  onSize?: (w: number, h: number) => void;
  onPlaying?: () => void;
  onPause?: () => void;
  onWaiting?: () => void;
  onSeeked?: () => void;
  onEnded?: () => void;
  onError?: (msg: string) => void;
  onClick?: () => void;
  className?: string;
};

/** 只负责「播」：hls.js + video 元素，控制条由外层渲染。 */
const VideoSurface = forwardRef<VideoHandle, Props>(function VideoSurface(
  { src, poster, autoPlay = true, active = true, diagnosticContext = {}, muted = false, loop = false, fit = "contain",
    scale = 1, panX = 0, panY = 0, isGesturing = false,
    volume = 1, rate = 1,
    onTime, onDuration, onSize, onPlaying, onPause, onWaiting, onSeeked, onEnded, onError, onClick, className = "" },
  ref,
) {
  const backend = detectActiveBackend();
  const isMedia3 = backend === "android-media3";
  const ownerIdRef = useRef(0);
  if (!ownerIdRef.current) ownerIdRef.current = ++nextMedia3OwnerId;

  const stageBoxRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<HlsType | null>(null);
  const recoverCountRef = useRef(0);
  const recoverTimerRef = useRef<number | null>(null);
  const seekResumeTimerRef = useRef<number | null>(null);
  const seekResumeHandlerRef = useRef<(() => void) | null>(null);
  const lastMediaRecoverRef = useRef(0);
  const reloadStartTimeRef = useRef<number | null>(null);
  const lastSizeRef = useRef({ w: 0, h: 0 });
  const [ready, setReady] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const mediaBase = useStore((s) => s.mediaBase);
  const { trace, requestSeek } = usePlayerDiagnostics(videoRef, hlsRef, { ...diagnosticContext, active, resource: mediaResource(src) });
  const activity = usePlaybackActivity(videoRef, hlsRef, { active, autoPlay, src, trace });

  const activeRef = useRef(active);
  activeRef.current = active;
  const media3TimeRef = useRef(0);
  const media3DurationRef = useRef(0);
  const media3LastReportedDurRef = useRef(0);
  const media3PausedRef = useRef(!autoPlay);
  const media3EndedRef = useRef(false);
  const media3ReadyRef = useRef(false);
  const media3PlayingReportedRef = useRef(false);
  const media3WantedRef = useRef(autoPlay);
  const media3ResumePosRef = useRef(0);
  const media3PendingSeekRef = useRef<number | null>(null);
  const media3PendingSeekEventRef = useRef(false);
  const callbacksRef = useRef({
    onTime,
    onDuration,
    onSize,
    onPlaying,
    onPause,
    onWaiting,
    onSeeked,
    onEnded,
    onError,
    loop,
  });
  callbacksRef.current = {
    onTime,
    onDuration,
    onSize,
    onPlaying,
    onPause,
    onWaiting,
    onSeeked,
    onEnded,
    onError,
    loop,
  };
  const nearEndFiredRef = useRef(false);

  const reportSizeAndDuration = (v: HTMLVideoElement) => {
    if (v.duration && Number.isFinite(v.duration) && v.duration > 0) {
      onDuration?.(v.duration);
    }
    const w = v.videoWidth || 0;
    const h = v.videoHeight || 0;
    if (w > 0 && h > 0 && (w !== lastSizeRef.current.w || h !== lastSizeRef.current.h)) {
      lastSizeRef.current = { w, h };
      onSize?.(w, h);
    }
  };

  const cancelSeekResume = () => {
    if (seekResumeTimerRef.current !== null) {
      window.clearTimeout(seekResumeTimerRef.current);
      seekResumeTimerRef.current = null;
    }
    const handler = seekResumeHandlerRef.current;
    seekResumeHandlerRef.current = null;
    if (handler) {
      videoRef.current?.removeEventListener("seeked", handler);
      videoRef.current?.removeEventListener("canplay", handler);
    }
  };

  const safeSeek = (t: number, sourceOrAutoResume: string | boolean = "handle") => {
    if (!Number.isFinite(t)) return;
    if (isMedia3) {
      const bridge = getMedia3Bridge();
      if (!bridge || !isMedia3SessionOwner(ownerIdRef.current)) return;
      const dur = media3DurationRef.current;
      const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, t)) : Math.max(0, t);
      const source = typeof sourceOrAutoResume === "string" ? sourceOrAutoResume : "handle";
      const autoResume = typeof sourceOrAutoResume === "boolean" ? sourceOrAutoResume : !media3PausedRef.current;
      callbacksRef.current.onWaiting?.();
      media3TimeRef.current = target;
      media3EndedRef.current = false;
      media3PendingSeekEventRef.current = true;
      trace("seek.assigned", { target, source, backend: "android-media3" });
      if (media3ReadyRef.current) {
        media3PendingSeekRef.current = null;
        bridge.seek(target);
      } else {
        media3PendingSeekRef.current = target;
      }
      if (autoResume && activeRef.current) {
        media3WantedRef.current = true;
        media3PausedRef.current = false;
        bridge.play();
      }
      return;
    }

    const v = videoRef.current;
    if (!v) return;
    cancelSeekResume();
    const dur = v.duration && Number.isFinite(v.duration) ? v.duration : 0;
    const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, t)) : Math.max(0, t);
    const source = typeof sourceOrAutoResume === "string" ? sourceOrAutoResume : "handle";
    const autoResume = typeof sourceOrAutoResume === "boolean" ? sourceOrAutoResume : !v.paused;

    requestSeek(target, source);
    onWaiting?.();
    if (hlsRef.current) {
      try {
        hlsRef.current.startLoad(target);
      } catch { /* ignore */ }
    }

    try {
      v.currentTime = target;
      trace("seek.assigned", { target, source });
    } catch (e) {
      trace("seek.rejected", { error_name: (e as Error).name });
    }

    if (autoResume && activity.isActive()) {
      const resumeOnce = () => {
        cancelSeekResume();
        if (activity.isActive()) activity.play("seek_resume", true);
      };
      seekResumeHandlerRef.current = resumeOnce;
      v.addEventListener("seeked", resumeOnce, { once: true });
      v.addEventListener("canplay", resumeOnce, { once: true });
      // 兜底：若 350ms 内已经就绪则直接播
      seekResumeTimerRef.current = window.setTimeout(() => {
        if (seekResumeHandlerRef.current !== resumeOnce) return;
        cancelSeekResume();
        if (v.readyState >= 2 && v.paused && activity.isActive()) {
          activity.play("seek_resume", true);
        }
      }, 350);
    }
  };

  useEffect(() => {
    reloadStartTimeRef.current = null;
    media3TimeRef.current = 0;
    media3DurationRef.current = 0;
    media3LastReportedDurRef.current = 0;
    media3PausedRef.current = !autoPlay;
    media3EndedRef.current = false;
    media3ReadyRef.current = false;
    media3PlayingReportedRef.current = false;
    media3WantedRef.current = autoPlay;
    media3ResumePosRef.current = 0;
    media3PendingSeekRef.current = null;
    media3PendingSeekEventRef.current = false;
    nearEndFiredRef.current = false;
  }, [src, autoPlay]);

  const applyMuteState = (m: boolean) => {
    if (isMedia3) {
      const bridge = getMedia3Bridge();
      if (!bridge || !isMedia3SessionOwner(ownerIdRef.current)) return;
      if (!m) {
        bridge.setVolume(volume > 0 ? volume : 0.7);
      }
      bridge.setMuted(m);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    const wasPlaying = !v.paused && !v.ended;
    if (!m && v.volume <= 0) {
      v.volume = volume > 0 ? volume : 0.7;
    }
    v.muted = m;
    if (!m && wasPlaying && activity.isActive()) {
      if (v.paused) {
        activity.play("unmute_resume", true);
      } else {
        queueMicrotask(() => {
          const cur = videoRef.current;
          if (cur && cur.paused && !cur.ended && activity.isActive()) {
            activity.play("unmute_resume", true);
          }
        });
      }
    }
  };

  useImperativeHandle(ref, () => ({
    el: () => (isMedia3 ? null : videoRef.current),
    isPaused: () => (isMedia3 ? media3PausedRef.current : (videoRef.current?.paused ?? true)),
    currentTime: () => (isMedia3 ? media3TimeRef.current : (videoRef.current?.currentTime ?? 0)),
    enterPip: () => (isMedia3 ? enterMedia3Pip() : false),
    play: () => {
      if (isMedia3) {
        if (!activeRef.current || !isMedia3SessionOwner(ownerIdRef.current)) return;
        media3WantedRef.current = true;
        media3PausedRef.current = false;
        getMedia3Bridge()?.play();
        return;
      }
      activity.play("handle");
    },
    pause: () => {
      if (isMedia3) {
        if (!isMedia3SessionOwner(ownerIdRef.current)) return;
        media3WantedRef.current = false;
        media3PausedRef.current = true;
        getMedia3Bridge()?.pause();
        return;
      }
      activity.pause();
    },
    toggle: () => {
      if (isMedia3) {
        if (!isMedia3SessionOwner(ownerIdRef.current)) return;
        trace("toggle.request", { backend: "android-media3" });
        if (media3PausedRef.current) {
          if (!activeRef.current) return;
          media3WantedRef.current = true;
          media3PausedRef.current = false;
          getMedia3Bridge()?.play();
        } else {
          media3WantedRef.current = false;
          media3PausedRef.current = true;
          getMedia3Bridge()?.pause();
        }
        return;
      }
      const v = videoRef.current;
      if (!v) return;
      trace("toggle.request");
      if (v.paused) activity.play("toggle"); else activity.pause("toggle");
    },
    seek: (t: number, sourceOrAutoResume: string | boolean = "handle") => safeSeek(t, sourceOrAutoResume),
    trace,
    rate: (r: number) => {
      if (isMedia3) {
        if (isMedia3SessionOwner(ownerIdRef.current)) getMedia3Bridge()?.setRate(r);
        return;
      }
      const v = videoRef.current;
      if (v) v.playbackRate = r;
    },
    mute: (m: boolean) => applyMuteState(m),
    volume: (vol: number) => {
      if (isMedia3) {
        if (isMedia3SessionOwner(ownerIdRef.current)) getMedia3Bridge()?.setVolume(vol);
        return;
      }
      const v = videoRef.current;
      if (v) v.volume = vol;
    },
    capabilities: () => getPlaybackCapabilities(),
    reload: () => {
      if (isMedia3) {
        media3ResumePosRef.current = media3TimeRef.current > 0 ? media3TimeRef.current : 0;
        media3WantedRef.current = true;
        setReady(false);
        setReloadSeq((n) => n + 1);
        return;
      }
      const v = videoRef.current;
      if (!v) return;
      recoverCountRef.current = 0;
      lastMediaRecoverRef.current = 0;
      if (recoverTimerRef.current !== null) {
        window.clearTimeout(recoverTimerRef.current);
        recoverTimerRef.current = null;
      }
      const cur = v.currentTime || 0;
      if (hlsRef.current) {
        try {
          hlsRef.current.startLoad(cur);
          activity.play("reload");
          return;
        } catch { /* ignore */ }
      }
      const proxied = isLocalMedia(src);
      const url = proxied ? src : mediaUrl(src);
      if (!url) return;
      const shouldUseHls = isPlaylistUrl(url) || !isSegmentUrl(url);
      if (shouldUseHls) {
        reloadStartTimeRef.current = cur > 0 ? cur : null;
        setReloadSeq((n) => n + 1);
        return;
      }
      v.load();
      if (cur > 0) {
        try { v.currentTime = cur; } catch { /* ignore */ }
      }
      activity.play("reload");
    },
  }));

  // Android Media3 原生播放与舞台 DOM 矩形同步
  useEffect(() => {
    if (!isMedia3 || !active || !src) return undefined;
    const url = resolveMedia3Url(src);
    if (!url) return undefined;
    const ownerId = ownerIdRef.current;
    const bridge = acquireMedia3Session(ownerId);
    if (!bridge) return undefined;

    setReady(false);
    media3ReadyRef.current = false;
    media3PlayingReportedRef.current = false;
    media3EndedRef.current = false;
    nearEndFiredRef.current = false;
    lastSizeRef.current = { w: 0, h: 0 };
    media3LastReportedDurRef.current = 0;
    if (media3ResumePosRef.current > 0.5) {
      media3PendingSeekRef.current = media3ResumePosRef.current;
      media3ResumePosRef.current = 0;
    }

    trace("source.load", { engine: "android-media3", auto_play: media3WantedRef.current, resource: mediaResource(src) });

    const unsub = subscribeMedia3Events((type, payload) => {
      if (!isMedia3SessionOwner(ownerId)) return;
      const cb = callbacksRef.current;
      switch (type) {
        case "ready": {
          media3ReadyRef.current = true;
          setReady(true);
          if (media3PendingSeekRef.current !== null) {
            const target = media3PendingSeekRef.current;
            media3PendingSeekRef.current = null;
            bridge.seek(target);
          }
          if (media3PendingSeekEventRef.current) {
            media3PendingSeekEventRef.current = false;
            cb.onSeeked?.();
          }
          break;
        }
        case "time": {
          const p = payload as { currentTime?: number; duration?: number; buffered?: number };
          const t = typeof p.currentTime === "number" && Number.isFinite(p.currentTime) ? p.currentTime : 0;
          const d = typeof p.duration === "number" && Number.isFinite(p.duration) ? p.duration : 0;
          const bufSec = typeof p.buffered === "number" && Number.isFinite(p.buffered) ? p.buffered : 0;
          const prevT = media3TimeRef.current;
          media3TimeRef.current = t;
          if (d > 0) {
            media3DurationRef.current = d;
            if (Math.abs(d - media3LastReportedDurRef.current) > 0.25) {
              media3LastReportedDurRef.current = d;
              cb.onDuration?.(d);
            }
            playbackProgressStore.setBuffered(Math.max(0, Math.min(1, bufSec / d)));
            if (!media3ReadyRef.current) {
              media3ReadyRef.current = true;
              setReady(true);
            }
            if (!media3PlayingReportedRef.current && t > prevT + 0.02 && activeRef.current) {
              media3PlayingReportedRef.current = true;
              media3PausedRef.current = false;
              cb.onPlaying?.();
            }
          }
          cb.onTime?.(t);
          if (media3PendingSeekEventRef.current) {
            media3PendingSeekEventRef.current = false;
            cb.onSeeked?.();
          }
          break;
        }
        case "size": {
          const p = payload as { width?: number; height?: number };
          const w = p.width || 0;
          const h = p.height || 0;
          if (w > 0 && h > 0 && (w !== lastSizeRef.current.w || h !== lastSizeRef.current.h)) {
            lastSizeRef.current = { w, h };
            cb.onSize?.(w, h);
          }
          break;
        }
        case "playing": {
          media3ReadyRef.current = true;
          media3PlayingReportedRef.current = true;
          media3PausedRef.current = false;
          media3EndedRef.current = false;
          setReady(true);
          if (media3PendingSeekEventRef.current) {
            media3PendingSeekEventRef.current = false;
            cb.onSeeked?.();
          }
          if (activeRef.current) cb.onPlaying?.();
          break;
        }
        case "paused": {
          media3PlayingReportedRef.current = false;
          media3PausedRef.current = true;
          cb.onPause?.();
          break;
        }
        case "waiting": {
          media3PlayingReportedRef.current = false;
          cb.onWaiting?.();
          break;
        }
        case "pip": {
          runBurst(450);
          break;
        }
        case "ended": {
          media3EndedRef.current = true;
          media3PausedRef.current = true;
          if (cb.loop) {
            bridge.seek(0);
            bridge.play();
            break;
          }
          if (!nearEndFiredRef.current && activeRef.current) {
            nearEndFiredRef.current = true;
            cb.onEnded?.();
          }
          break;
        }
        case "error": {
          const p = payload as { message?: string };
          if (activeRef.current) cb.onError?.(p.message || "原生视频加载失败");
          break;
        }
        default:
          break;
      }
    });

    bridge.setFit(fit);
    bridge.load(url, media3WantedRef.current, muted, volume > 0 ? volume : 0.7, rate);

    const syncNow = () => syncStageElementBounds(ownerId, stageBoxRef.current, activeRef.current);

    let burstRaf = 0;
    let burstUntil = 0;
    const runBurst = (durationMs = 450) => {
      burstUntil = Math.max(burstUntil, performance.now() + durationMs);
      if (burstRaf) return;
      const tick = () => {
        syncNow();
        if (performance.now() < burstUntil) {
          burstRaf = window.requestAnimationFrame(tick);
        } else {
          burstRaf = 0;
        }
      };
      burstRaf = window.requestAnimationFrame(tick);
    };

    syncNow();
    runBurst(500);

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => runBurst(220)) : null;
    if (ro && stageBoxRef.current) {
      ro.observe(stageBoxRef.current);
      ro.observe(document.documentElement);
    }
    const onLayoutShift = () => runBurst(320);
    window.addEventListener("resize", onLayoutShift);
    window.addEventListener("orientationchange", onLayoutShift);
    window.addEventListener("scroll", syncNow, { capture: true, passive: true });
    window.addEventListener("animationend", syncNow, { capture: true });
    window.addEventListener("transitionend", syncNow, { capture: true });

    return () => {
      trace("source.cleanup", { backend: "android-media3" });
      media3ResumePosRef.current = media3TimeRef.current;
      media3WantedRef.current = !media3PausedRef.current;
      if (burstRaf) window.cancelAnimationFrame(burstRaf);
      ro?.disconnect();
      window.removeEventListener("resize", onLayoutShift);
      window.removeEventListener("orientationchange", onLayoutShift);
      window.removeEventListener("scroll", syncNow, { capture: true });
      window.removeEventListener("animationend", syncNow, { capture: true });
      window.removeEventListener("transitionend", syncNow, { capture: true });
      unsub();
      releaseMedia3Session(ownerId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, reloadSeq, mediaBase, isMedia3, active]);

  useEffect(() => {
    if (!isMedia3 || !active || !isMedia3SessionOwner(ownerIdRef.current)) return;
    getMedia3Bridge()?.setFit(fit);
    const raf = window.requestAnimationFrame(() => {
      syncStageElementBounds(ownerIdRef.current, stageBoxRef.current, activeRef.current);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isMedia3, active, fit, scale, panX, panY]);

  useEffect(() => {
    if (isMedia3) return undefined;
    const video = videoRef.current;
    if (!video || !src) return;
    setReady(false);
    recoverCountRef.current = 0;
    lastMediaRecoverRef.current = 0;
    lastSizeRef.current = { w: 0, h: 0 };
    if (recoverTimerRef.current !== null) {
      window.clearTimeout(recoverTimerRef.current);
      recoverTimerRef.current = null;
    }
    cancelSeekResume();
    if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }

    const proxied = isLocalMedia(src);
    const url = proxied ? src : mediaUrl(src);
    if (!url) return;
    let cancelled = false;
    const useHls = isPlaylistUrl(url) || !isSegmentUrl(url);
    const isIos = platform === "ios";

    /* 换源时先把音量/倍速套回去：hls 重新 attach 后浏览器会把它们重置成默认值 */
    const applySettings = () => {
      const v = videoRef.current;
      if (!v) return;
      v.volume = volume;
      v.muted = muted;
      v.playbackRate = rate;
    };
    applySettings();

    if (useHls) {
      void loadHls()
        .then((Hls) => {
          if (cancelled) return;
          const v = videoRef.current;
          if (!v) return;
          const supported = Hls.isSupported();
          trace("source.load", { engine: supported ? "hls.js" : "native", auto_play: autoPlay, resource: mediaResource(src) });
          applySettings();
          if (!supported) {
            v.src = url;
            if (autoPlay) activity.play("native_autoplay", true);
            return;
          }
          const hls = new Hls({
            // 禁用从插播/内容引导 JSON 派生直连 URL 的可选功能。
            interstitialsController: undefined,
            contentSteeringController: undefined,
            enableInterstitialPlayback: false,
            // iOS WKWebView 下保留主线程加载以防 Worker 跨代理中断不稳定
            enableWorker: !isIos,
            // Prefer standard MSE on macOS; hls.js handles MMS-only fallback and seek recovery.
            preferManagedMediaSource: false,
            autoStartLoad: false,
            lowLatencyMode: false,
            maxBufferLength: 10,
            maxMaxBufferLength: 18,
            backBufferLength: 6,
            maxBufferSize: 15 * 1024 * 1024,
            maxBufferHole: 0.5,
            highBufferWatchdogPeriod: 2,
            nudgeOffset: 0.25,
            nudgeMaxRetry: 6,
            manifestLoadingTimeOut: 20000,
            manifestLoadingMaxRetry: 4,
            levelLoadingTimeOut: 20000,
            levelLoadingMaxRetry: 4,
            fragLoadingTimeOut: 25000,
            fragLoadingMaxRetry: 6,
            fragLoadingRetryDelay: 400,
            startFragPrefetch: true,
          });
          hlsRef.current = hls;
          observeHls(hls, trace, Hls);
          hls.loadSource(url);
          hls.attachMedia(v);
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            const startPos = reloadStartTimeRef.current;
            reloadStartTimeRef.current = null;
            if (activity.isActive()) {
              if (startPos !== null) hls.startLoad(startPos);
              else hls.startLoad();
            }
            if (autoPlay || startPos !== null) activity.play("manifest_autoplay", true);
          });
          hls.on(Hls.Events.FRAG_LOADED, () => {
            recoverCountRef.current = 0;
          });
          hls.on(Hls.Events.FRAG_BUFFERED, () => {
            recoverCountRef.current = 0;
            setReady(true);
          });
          hls.on(Hls.Events.ERROR, (_e, data) => {
            // 非致命卡顿错误（常见于拖动进度条后缓冲空洞）：主动触发加载与微调跳帧
            if (!data.fatal) {
              if (
                activity.isActive() && (
                  data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR ||
                  data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR ||
                  data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT
                )
              ) {
                try {
                  hls.startLoad(v.currentTime || -1);
                } catch { /* ignore */ }
              }
              return;
            }

            if (!activity.isActive()) return;

            // 致命错误：优先自动重连/恢复解码器，最多静默恢复 4 次；耗尽后立即停流并报错
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              if (recoverCountRef.current < 4) {
                recoverCountRef.current += 1;
                const delay = 250 * recoverCountRef.current;
                if (recoverTimerRef.current !== null) window.clearTimeout(recoverTimerRef.current);
                recoverTimerRef.current = window.setTimeout(() => {
                  recoverTimerRef.current = null;
                  if (!hlsRef.current || !activity.isActive()) return;
                  try {
                    hlsRef.current.startLoad(v.currentTime || -1);
                    if (!v.paused) v.play().catch(() => {});
                  } catch { /* ignore */ }
                }, delay);
                return;
              }
              try { hls.stopLoad(); } catch { /* ignore */ }
              onError?.(`${data.type}/${data.details}`);
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              if (recoverCountRef.current < 4) {
                const runMediaRecover = () => {
                  lastMediaRecoverRef.current = Date.now();
                  recoverCountRef.current += 1;
                  if (recoverCountRef.current === 2) hls.swapAudioCodec();
                  hls.recoverMediaError();
                  v.play().catch(() => {});
                };
                const elapsed = Date.now() - lastMediaRecoverRef.current;
                if (elapsed >= 5000) {
                  if (recoverTimerRef.current !== null) {
                    window.clearTimeout(recoverTimerRef.current);
                    recoverTimerRef.current = null;
                  }
                  try { runMediaRecover(); } catch { /* ignore */ }
                } else if (recoverTimerRef.current === null) {
                  recoverTimerRef.current = window.setTimeout(() => {
                    recoverTimerRef.current = null;
                    if (!hlsRef.current || !activity.isActive()) return;
                    try { runMediaRecover(); } catch { /* ignore */ }
                  }, 5000 - elapsed);
                }
                return;
              }
              try { hls.stopLoad(); } catch { /* ignore */ }
              onError?.(`${data.type}/${data.details}`);
            } else {
              try { hls.stopLoad(); } catch { /* ignore */ }
              onError?.(`${data.type}/${data.details}`);
              hls.destroy();
              hlsRef.current = null;
            }
          });
        })
        .catch((err) => {
          if (!cancelled) onError?.(err instanceof Error ? err.message : "播放器引擎加载失败");
        });
    } else {
      trace("source.load", { engine: "native", auto_play: autoPlay, resource: mediaResource(src) });
      video.src = url;
      if (autoPlay) activity.play("native_autoplay", true);
    }

    return () => {
      cancelled = true;
      trace("source.cleanup");
      if (recoverTimerRef.current !== null) {
        window.clearTimeout(recoverTimerRef.current);
        recoverTimerRef.current = null;
      }
      cancelSeekResume();
      if (hlsRef.current) {
        try {
          hlsRef.current.stopLoad();
          hlsRef.current.detachMedia();
          hlsRef.current.destroy();
        } catch { /* ignore */ }
        hlsRef.current = null;
      }
      if (video) {
        try {
          video.pause();
          video.removeAttribute("src");
          video.load();
        } catch { /* ignore */ }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, reloadSeq, mediaBase, isMedia3]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { applyMuteState(muted); }, [muted, isMedia3]);
  useEffect(() => {
    if (isMedia3) {
      if (active && isMedia3SessionOwner(ownerIdRef.current)) getMedia3Bridge()?.setVolume(volume);
      return;
    }
    if (videoRef.current) videoRef.current.volume = volume;
  }, [volume, isMedia3, active]);
  useEffect(() => {
    if (isMedia3) {
      if (active && isMedia3SessionOwner(ownerIdRef.current)) getMedia3Bridge()?.setRate(rate);
      return;
    }
    if (videoRef.current) videoRef.current.playbackRate = rate;
  }, [rate, isMedia3, active]);

  const reapply = (v: HTMLVideoElement) => {
    v.volume = volume;
    v.muted = muted;
    v.playbackRate = rate;
  };

  // Native Resize Event listener for HTMLVideoElement (React doesn't always bind onResize on <video>)
  useEffect(() => {
    if (isMedia3) return undefined;
    const v = videoRef.current;
    if (!v) return undefined;
    const onVideoResize = () => reportSizeAndDuration(v);
    v.addEventListener("resize", onVideoResize);
    return () => v.removeEventListener("resize", onVideoResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, isMedia3]);

  const hasTransform = scale !== 1 || panX !== 0 || panY !== 0;

  if (isMedia3) {
    return (
      <div
        ref={stageBoxRef}
        onClick={onClick}
        className={`relative w-full h-full overflow-hidden ${active ? "bg-transparent hg-media3-surface" : "bg-black"} ${className}`}
      >
        {!ready && poster && (
          <img
            src={poster}
            alt=""
            className={`absolute inset-0 w-full h-full pointer-events-none ${fit === "cover" ? "object-cover" : "object-contain"}`}
          />
        )}
      </div>
    );
  }

  return (
    <div className={`relative w-full h-full bg-black overflow-hidden ${className}`}>
      {!ready && poster && (
        <img
          src={poster}
          alt=""
          className={`absolute inset-0 w-full h-full pointer-events-none ${fit === "cover" ? "object-cover" : "object-contain"}`}
        />
      )}
      <video
        ref={videoRef}
        playsInline
        webkit-playsinline="true"
        preload="auto"
        muted={muted}
        loop={loop}
        onClick={onClick}
        className={`w-full h-full bg-black ${fit === "cover" ? "object-cover" : "object-contain"}`}
        style={{
          opacity: ready ? 1 : 0,
          transform: hasTransform ? `translate3d(${panX}px, ${panY}px, 0) scale(${scale})` : "translateZ(0)",
          transformOrigin: "center center",
          transition: isGesturing ? "opacity .25s" : "opacity .25s, transform .2s cubic-bezier(.2,0,0,1)",
        }}
        onLoadedData={(e) => {
          const v = e.target as HTMLVideoElement;
          setReady(true);
          reapply(v);
          reportSizeAndDuration(v);
        }}
        onCanPlay={(e) => {
          const v = e.target as HTMLVideoElement;
          setReady(true);
          reportSizeAndDuration(v);
        }}
        onTimeUpdate={(e) => {
          const v = e.target as HTMLVideoElement;
          onTime?.(v.currentTime);
          if (lastSizeRef.current.w === 0 && v.videoWidth > 0) {
            reportSizeAndDuration(v);
          }
          // 部分 HLS 流容器标称时长比最后一个分片略长 0.5~1.2s，接近片尾时提前触发连播。
          if (!loop && !nearEndFiredRef.current && activity.isActive() && v.duration > 5 && v.currentTime >= v.duration - 0.35) {
            nearEndFiredRef.current = true;
            onEnded?.();
          }
        }}
        onLoadedMetadata={(e) => {
          const v = e.target as HTMLVideoElement;
          reapply(v);
          reportSizeAndDuration(v);
        }}
        onPlay={() => { if (activity.isActive()) onPlaying?.(); }}
        onPause={() => onPause?.()}
        onWaiting={(e) => {
          const v = e.target as HTMLVideoElement;
          if (!loop && !nearEndFiredRef.current && activity.isActive() && v.duration > 5 && v.currentTime >= v.duration - 1.5) {
            nearEndFiredRef.current = true;
            onEnded?.();
            return;
          }
          onWaiting?.();
        }}
        onPlaying={(e) => {
          setReady(true);
          recoverCountRef.current = 0;
          reportSizeAndDuration(e.target as HTMLVideoElement);
          if (activity.isActive()) onPlaying?.();
        }}
        onSeeking={() => onWaiting?.()}
        onSeeked={() => {
          onSeeked?.();
          const v = videoRef.current;
          if (v && !v.paused && activity.isActive()) onPlaying?.();
        }}
        onError={(e) => {
          const v = e.currentTarget;
          if (!v.getAttribute("src") || hlsRef.current || !activity.isActive()) return;
          onError?.(v.error?.message || "视频加载失败");
        }}
        onEnded={() => {
          if (!nearEndFiredRef.current && activity.isActive()) {
            nearEndFiredRef.current = true;
            onEnded?.();
          }
        }}
      />
    </div>
  );
});

export default VideoSurface;
