import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import type HlsType from "hls.js";
import { useStore } from "../store";
import { playbackProgressStore } from "../playbackStore";
import { mediaResource, usePlayerDiagnostics } from "../playbackDiagnostics";
import { getPlaybackCapabilities } from "../player/types";
import {
  acquireMedia3Session,
  enterMedia3Pip,
  getMedia3Bridge,
  isMedia3PipActive,
  isMedia3SessionOwner,
  releaseMedia3Session,
  resolveMedia3Url,
  subscribeMedia3Events,
  syncMedia3Bounds,
  useMedia3Pip,
} from "../player/Media3Backend";
import type { Props, VideoHandle } from "./VideoSurface";

let nextMedia3OwnerId = 0;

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

/** Android 原生 ExoPlayer / Media3 播放面（舞台矩形通过 Bridge 同步给原生层）。 */
const Media3Surface = forwardRef<VideoHandle, Props>(function Media3Surface(
  {
    src,
    poster,
    autoPlay = true,
    active = true,
    diagnosticContext = {},
    muted = false,
    loop = false,
    fit = "contain",
    volume = 1,
    rate = 1,
    onTime,
    onDuration,
    onSize,
    onPlaying,
    onPause,
    onWaiting,
    onSeeked,
    onEnded,
    onError,
    onClick,
    className = "",
  },
  ref,
) {
  const ownerIdRef = useRef(0);
  if (!ownerIdRef.current) ownerIdRef.current = ++nextMedia3OwnerId;

  const stageBoxRef = useRef<HTMLDivElement>(null);
  const nullVideoRef = useRef<HTMLVideoElement>(null);
  const nullHlsRef = useRef<HlsType | null>(null);
  const lastSizeRef = useRef({ w: 0, h: 0 });
  const [ready, setReady] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const mediaBase = useStore((s) => s.mediaBase);
  const { trace } = usePlayerDiagnostics(nullVideoRef, nullHlsRef, {
    ...diagnosticContext,
    active,
    resource: mediaResource(src),
  });

  const activeRef = useRef(active);
  activeRef.current = active;
  const fitRef = useRef(fit);
  fitRef.current = fit;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const traceRef = useRef(trace);
  traceRef.current = trace;
  const pipActive = useMedia3Pip();
  const sessionActive = active || pipActive;
  const reloadingRef = useRef(false);
  const acceptNativeEventsRef = useRef(false);
  const sessionActiveRef = useRef(sessionActive);
  sessionActiveRef.current = sessionActive;
  const seekSettleTimerRef = useRef<number | null>(null);
  const isHiddenNonPip = () => typeof document !== "undefined" && document.hidden && !isMedia3PipActive();
  const loadedKeyRef = useRef<string | null>(null);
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
  const nearEndFiredRef = useRef(false);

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

  useEffect(() => {
    setReady(false);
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
    const bridge = getMedia3Bridge();
    if (!bridge || !isMedia3SessionOwner(ownerIdRef.current)) return;
    if (!m) {
      bridge.setVolume(volumeRef.current > 0 ? volumeRef.current : 0.7);
    }
    bridge.setMuted(m);
  };
  const applyMuteRef = useRef(applyMuteState);
  applyMuteRef.current = applyMuteState;

  useImperativeHandle(ref, () => ({
    el: () => null,
    isPaused: () => media3PausedRef.current,
    currentTime: () => media3TimeRef.current,
    enterPip: () => enterMedia3Pip(),
    play: () => {
      if (!sessionActiveRef.current || isHiddenNonPip() || !isMedia3SessionOwner(ownerIdRef.current)) return;
      media3WantedRef.current = true;
      media3PausedRef.current = false;
      getMedia3Bridge()?.play();
    },
    pause: () => {
      if (!isMedia3SessionOwner(ownerIdRef.current)) return;
      media3WantedRef.current = false;
      media3PausedRef.current = true;
      getMedia3Bridge()?.pause();
    },
    toggle: () => {
      if (!isMedia3SessionOwner(ownerIdRef.current)) return;
      traceRef.current("toggle.request", { backend: "android-media3" });
      if (media3PausedRef.current) {
        if (!sessionActiveRef.current || isHiddenNonPip()) return;
        media3WantedRef.current = true;
        media3PausedRef.current = false;
        getMedia3Bridge()?.play();
      } else {
        media3WantedRef.current = false;
        media3PausedRef.current = true;
        getMedia3Bridge()?.pause();
      }
    },
    seek: (t: number, sourceOrAutoResume: string | boolean = "handle") => {
      if (!Number.isFinite(t)) return;
      const bridge = getMedia3Bridge();
      if (!bridge || !isMedia3SessionOwner(ownerIdRef.current)) return;
      const dur = media3DurationRef.current;
      const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, t)) : Math.max(0, t);
      const source = typeof sourceOrAutoResume === "string" ? sourceOrAutoResume : "handle";
      const autoResume = typeof sourceOrAutoResume === "boolean" ? sourceOrAutoResume : !media3PausedRef.current;
      callbacksRef.current.onWaiting?.();
      media3TimeRef.current = target;
      media3EndedRef.current = false;
      nearEndFiredRef.current = false;
      media3PendingSeekEventRef.current = true;
      traceRef.current("seek.assigned", { target, source, backend: "android-media3" });
      if (media3ReadyRef.current) {
        media3PendingSeekRef.current = null;
        bridge.seek(target);
      } else {
        media3PendingSeekRef.current = target;
      }
      if (seekSettleTimerRef.current !== null) {
        window.clearTimeout(seekSettleTimerRef.current);
        seekSettleTimerRef.current = null;
      }
      if (autoResume && sessionActiveRef.current && !isHiddenNonPip()) {
        media3WantedRef.current = true;
        media3PausedRef.current = false;
        bridge.play();
      } else if (media3PausedRef.current) {
        seekSettleTimerRef.current = window.setTimeout(() => {
          seekSettleTimerRef.current = null;
          if (media3PendingSeekEventRef.current && media3ReadyRef.current) {
            media3PendingSeekEventRef.current = false;
            callbacksRef.current.onSeeked?.(media3PausedRef.current);
          }
        }, 450);
      }
    },
    trace: (event: string, data?: Record<string, unknown>) => traceRef.current(event, data),
    rate: (r: number) => {
      if (isMedia3SessionOwner(ownerIdRef.current)) getMedia3Bridge()?.setRate(r);
    },
    mute: (m: boolean) => applyMuteRef.current(m),
    volume: (vol: number) => {
      if (isMedia3SessionOwner(ownerIdRef.current)) getMedia3Bridge()?.setVolume(vol);
    },
    capabilities: () => getPlaybackCapabilities(),
    reload: () => {
      reloadingRef.current = true;
      media3ResumePosRef.current = media3TimeRef.current > 0 ? media3TimeRef.current : 0;
      media3WantedRef.current = true;
      setReady(false);
      setReloadSeq((n) => n + 1);
    },
  }), []);

  const releaseSession = useCallback(() => {
    loadedKeyRef.current = null;
    releaseMedia3Session(ownerIdRef.current);
  }, []);

  useEffect(() => () => {
    releaseSession();
  }, [releaseSession]);

  useEffect(() => {
    if (!sessionActive) return undefined;
    const ownerId = ownerIdRef.current;
    const bridge = acquireMedia3Session(ownerId);
    if (!bridge) return undefined;

    let singleRaf = 0;
    let burstRaf = 0;
    let burstUntil = 0;
    const syncNow = () => syncStageElementBounds(ownerId, stageBoxRef.current, activeRef.current || isMedia3PipActive());
    const scheduleSync = () => {
      if (singleRaf || burstRaf) return;
      singleRaf = window.requestAnimationFrame(() => {
        singleRaf = 0;
        syncNow();
      });
    };
    const runBurst = (durationMs = 450) => {
      if (singleRaf) {
        window.cancelAnimationFrame(singleRaf);
        singleRaf = 0;
      }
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

    const unsub = subscribeMedia3Events((type, payload) => {
      if (!isMedia3SessionOwner(ownerId)) return;
      if (type !== "pip" && !acceptNativeEventsRef.current) return;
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
            cb.onSeeked?.(media3PausedRef.current);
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
              if (media3PendingSeekRef.current !== null) {
                const target = media3PendingSeekRef.current;
                media3PendingSeekRef.current = null;
                bridge.seek(target);
              }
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
            cb.onSeeked?.(media3PausedRef.current);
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
            cb.onSeeked?.(media3PausedRef.current);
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
          if (!nearEndFiredRef.current && sessionActiveRef.current) {
            nearEndFiredRef.current = true;
            cb.onEnded?.();
          }
          break;
        }
        case "error": {
          const p = payload as { message?: string };
          if (sessionActiveRef.current) cb.onError?.(p.message || "原生视频加载失败");
          break;
        }
        default:
          break;
      }
    });

    syncNow();
    runBurst(500);

    const stageEl = stageBoxRef.current;
    const scrollParent = stageEl?.closest(".fs-immersive, .fs-landscape") ? null : stageEl?.closest(".scroll-y");
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => runBurst(220)) : null;
    if (ro && stageEl) {
      ro.observe(stageEl);
      ro.observe(document.documentElement);
      if (scrollParent) ro.observe(scrollParent);
    }
    const onLayoutShift = () => runBurst(320);
    const onVisibilityChange = () => {
      if (document.hidden && !isMedia3PipActive() && isMedia3SessionOwner(ownerId)) {
        if (!media3PausedRef.current) {
          media3WantedRef.current = false;
          media3PausedRef.current = true;
          getMedia3Bridge()?.pause();
          traceRef.current("app.visibility_hidden", { backend: "android-media3", pip: false });
        }
      }
    };
    window.addEventListener("resize", onLayoutShift);
    window.addEventListener("orientationchange", onLayoutShift);
    scrollParent?.addEventListener("scroll", scheduleSync, { passive: true });
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      if (singleRaf) window.cancelAnimationFrame(singleRaf);
      if (burstRaf) window.cancelAnimationFrame(burstRaf);
      ro?.disconnect();
      window.removeEventListener("resize", onLayoutShift);
      window.removeEventListener("orientationchange", onLayoutShift);
      scrollParent?.removeEventListener("scroll", scheduleSync);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unsub();
      if (!activeRef.current && !isMedia3PipActive()) {
        media3ResumePosRef.current = media3TimeRef.current;
        media3WantedRef.current = !media3PausedRef.current;
        releaseSession();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionActive, releaseSession]);

  useEffect(() => {
    if (!sessionActive) {
      acceptNativeEventsRef.current = false;
      if (reloadingRef.current) reloadingRef.current = false;
      return undefined;
    }
    if (!src) {
      acceptNativeEventsRef.current = false;
      loadedKeyRef.current = "";
      reloadingRef.current = false;
      if (isMedia3SessionOwner(ownerIdRef.current)) {
        getMedia3Bridge()?.pause();
      }
      return undefined;
    }
    const url = resolveMedia3Url(src);
    if (!url) {
      acceptNativeEventsRef.current = false;
      reloadingRef.current = false;
      return undefined;
    }
    const ownerId = ownerIdRef.current;
    const bridge = acquireMedia3Session(ownerId);
    if (!bridge) {
      reloadingRef.current = false;
      return undefined;
    }

    const isReload = reloadingRef.current;
    reloadingRef.current = false;
    const loadKey = `${url}|${reloadSeq}|${mediaBase}`;
    if (!isReload && loadedKeyRef.current === loadKey) {
      return undefined;
    }
    loadedKeyRef.current = loadKey;

    if (isReload) {
      media3WantedRef.current = true;
    }
    const hiddenNonPip = typeof document !== "undefined" && document.hidden && !isMedia3PipActive();
    const shouldAutoPlay = media3WantedRef.current && !hiddenNonPip;
    if (hiddenNonPip) {
      media3PausedRef.current = true;
    }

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

    acceptNativeEventsRef.current = true;
    trace("source.load", { engine: "android-media3", auto_play: shouldAutoPlay, resource: mediaResource(src) });
    bridge.setFit(fitRef.current);
    bridge.load(url, shouldAutoPlay, mutedRef.current, volumeRef.current, rateRef.current);

    return () => {
      if (seekSettleTimerRef.current !== null) {
        window.clearTimeout(seekSettleTimerRef.current);
        seekSettleTimerRef.current = null;
      }
      trace("source.cleanup", { backend: "android-media3" });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, reloadSeq, mediaBase, sessionActive]);

  useEffect(() => {
    if (!sessionActive || !isMedia3SessionOwner(ownerIdRef.current)) return;
    getMedia3Bridge()?.setFit(fit);
    const raf = window.requestAnimationFrame(() => {
      syncStageElementBounds(ownerIdRef.current, stageBoxRef.current, activeRef.current);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [fit, sessionActive]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { applyMuteState(muted); }, [muted, sessionActive]);
  useEffect(() => {
    if (sessionActive && isMedia3SessionOwner(ownerIdRef.current)) getMedia3Bridge()?.setVolume(volume);
  }, [volume, sessionActive]);
  useEffect(() => {
    if (sessionActive && isMedia3SessionOwner(ownerIdRef.current)) getMedia3Bridge()?.setRate(rate);
  }, [rate, sessionActive]);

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
});

export default Media3Surface;
