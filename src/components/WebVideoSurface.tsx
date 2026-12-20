import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type HlsType from "hls.js";
import { isLocalMedia, isPlaylistUrl, isSegmentUrl, mediaUrl, platform } from "../api";
import { useStore } from "../store";
import { mediaResource, observeHls, usePlayerDiagnostics } from "../playbackDiagnostics";
import { isInActivePip, usePlaybackActivity } from "../usePlaybackActivity";
import { getPlaybackCapabilities } from "../player/types";
import type { Props, VideoHandle } from "./VideoSurface";

let hlsModulePromise: Promise<typeof HlsType> | null = null;
function loadHls(): Promise<typeof HlsType> {
  if (!hlsModulePromise) {
    hlsModulePromise = import("hls.js")
      .then((m) => m.default)
      .catch((err) => {
        hlsModulePromise = null;
        throw err;
      });
  }
  return hlsModulePromise;
}

/** Web / Desktop / iOS 播放面：hls.js 按需懒加载 + 原生 HTMLVideoElement 兜底。 */
const WebVideoSurface = forwardRef<VideoHandle, Props>(function WebVideoSurface(
  {
    src,
    poster,
    autoPlay = true,
    active = true,
    diagnosticContext = {},
    muted = false,
    loop = false,
    fit = "contain",
    scale = 1,
    panX = 0,
    panY = 0,
    isGesturing = false,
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
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<HlsType | null>(null);
  const networkRecoverCountRef = useRef(0);
  const mediaRecoverCountRef = useRef(0);
  const networkRecoverTimerRef = useRef<number | null>(null);
  const mediaRecoverTimerRef = useRef<number | null>(null);
  const seekResumeTimerRef = useRef<number | null>(null);
  const seekResumeHandlerRef = useRef<(() => void) | null>(null);
  const lastMediaRecoverRef = useRef(0);
  const nonFatalRecoverAtRef = useRef(0);
  const fatalHlsRef = useRef(false);
  const forceHlsForSrcRef = useRef<string | null>(null);
  const probingHlsRef = useRef<string | null>(null);
  const reloadStartTimeRef = useRef<number | null>(null);
  const lastSizeRef = useRef({ w: 0, h: 0 });
  const [ready, setReady] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const mediaBase = useStore((s) => s.mediaBase);
  const { trace, requestSeek } = usePlayerDiagnostics(videoRef, hlsRef, {
    ...diagnosticContext,
    active,
    resource: mediaResource(src),
  });
  const activity = usePlaybackActivity(videoRef, hlsRef, { active, autoPlay, src, trace });
  const nearEndFiredRef = useRef(false);
  const activityRef = useRef(activity);
  activityRef.current = activity;
  const srcRef = useRef(src);
  srcRef.current = src;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const traceRef = useRef(trace);
  traceRef.current = trace;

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
    const v = videoRef.current;
    if (!v) return;
    nearEndFiredRef.current = false;
    cancelSeekResume();
    const dur = v.duration && Number.isFinite(v.duration) ? v.duration : 0;
    const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, t)) : Math.max(0, t);
    const source = typeof sourceOrAutoResume === "string" ? sourceOrAutoResume : "handle";
    const autoResume = typeof sourceOrAutoResume === "boolean" ? sourceOrAutoResume : !v.paused;

    requestSeek(target, source);
    if (!v.seeking && Math.abs(v.currentTime - target) < 0.001) {
      onSeeked?.(v.paused);
      if (autoResume && activity.isActive()) activity.play("seek_resume", true);
      return;
    }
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
      onSeeked?.(v.paused);
      return;
    }

    if (autoResume && activity.isActive()) {
      const resumeOnce = () => {
        cancelSeekResume();
        if (activity.isActive()) activity.play("seek_resume", true);
      };
      seekResumeHandlerRef.current = resumeOnce;
      v.addEventListener("seeked", resumeOnce, { once: true });
      v.addEventListener("canplay", resumeOnce, { once: true });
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
    nearEndFiredRef.current = false;
  }, [src, autoPlay]);

  const applyMuteState = (m: boolean) => {
    const v = videoRef.current;
    if (!v) return;
    const wasPlaying = !v.paused && !v.ended;
    if (!m && v.volume <= 0) {
      v.volume = volumeRef.current > 0 ? volumeRef.current : 0.7;
    }
    v.muted = m;
    if (!m && wasPlaying && activityRef.current.isActive()) {
      if (v.paused) {
        activityRef.current.play("unmute_resume", true);
      } else {
        queueMicrotask(() => {
          const cur = videoRef.current;
          if (cur && cur.paused && !cur.ended && activityRef.current.isActive()) {
            activityRef.current.play("unmute_resume", true);
          }
        });
      }
    }
  };

  const safeSeekRef = useRef(safeSeek);
  safeSeekRef.current = safeSeek;
  const applyMuteRef = useRef(applyMuteState);
  applyMuteRef.current = applyMuteState;

  useImperativeHandle(ref, () => ({
    el: () => videoRef.current,
    isPaused: () => videoRef.current?.paused ?? true,
    currentTime: () => videoRef.current?.currentTime ?? 0,
    enterPip: () => false,
    play: () => activityRef.current.play("handle"),
    pause: () => activityRef.current.pause(),
    toggle: () => {
      const v = videoRef.current;
      if (!v) return;
      traceRef.current("toggle.request");
      if (v.paused) activityRef.current.play("toggle"); else activityRef.current.pause("toggle");
    },
    seek: (t: number, sourceOrAutoResume: string | boolean = "handle") => safeSeekRef.current(t, sourceOrAutoResume),
    trace: (event: string, data?: Record<string, unknown>) => traceRef.current(event, data),
    rate: (r: number) => {
      const v = videoRef.current;
      if (v) v.playbackRate = r;
    },
    mute: (m: boolean) => applyMuteRef.current(m),
    volume: (vol: number) => {
      const v = videoRef.current;
      if (v) v.volume = vol;
    },
    capabilities: () => getPlaybackCapabilities(),
    reload: () => {
      const v = videoRef.current;
      if (!v) return;
      networkRecoverCountRef.current = 0;
      mediaRecoverCountRef.current = 0;
      lastMediaRecoverRef.current = 0;
      if (networkRecoverTimerRef.current !== null) {
        window.clearTimeout(networkRecoverTimerRef.current);
        networkRecoverTimerRef.current = null;
      }
      if (mediaRecoverTimerRef.current !== null) {
        window.clearTimeout(mediaRecoverTimerRef.current);
        mediaRecoverTimerRef.current = null;
      }
      const cur = v.currentTime || 0;
      if (hlsRef.current && !fatalHlsRef.current && hlsRef.current.levels.length > 0) {
        try {
          hlsRef.current.startLoad(cur);
          activityRef.current.play("reload");
          return;
        } catch { /* ignore */ }
      }
      const curSrc = srcRef.current;
      const proxied = isLocalMedia(curSrc);
      const url = proxied ? curSrc : mediaUrl(curSrc);
      if (!url) return;
      const shouldUseHls =
        forceHlsForSrcRef.current === curSrc || isPlaylistUrl(url) || !isSegmentUrl(url);
      if (shouldUseHls || hlsRef.current) {
        reloadStartTimeRef.current = cur > 0 ? cur : null;
        setReloadSeq((n) => n + 1);
        return;
      }
      reloadStartTimeRef.current = cur > 0 ? cur : null;
      v.load();
      activityRef.current.play("reload");
    },
  }), []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;

    setReady(false);
    networkRecoverCountRef.current = 0;
    mediaRecoverCountRef.current = 0;
    lastMediaRecoverRef.current = 0;
    nonFatalRecoverAtRef.current = 0;
    fatalHlsRef.current = false;
    lastSizeRef.current = { w: 0, h: 0 };
    if (networkRecoverTimerRef.current !== null) {
      window.clearTimeout(networkRecoverTimerRef.current);
      networkRecoverTimerRef.current = null;
    }
    if (mediaRecoverTimerRef.current !== null) {
      window.clearTimeout(mediaRecoverTimerRef.current);
      mediaRecoverTimerRef.current = null;
    }
    cancelSeekResume();
    if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }

    const proxied = isLocalMedia(src);
    const url = proxied ? src : mediaUrl(src);
    if (!url) return;
    let cancelled = false;
    const useHls =
      forceHlsForSrcRef.current === src || isPlaylistUrl(url) || !isSegmentUrl(url);
    const isIos = platform === "ios";

    const applySettings = () => {
      const v = videoRef.current;
      if (!v) return;
      v.volume = volumeRef.current;
      v.muted = mutedRef.current;
      v.playbackRate = rateRef.current;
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
            interstitialsController: undefined,
            contentSteeringController: undefined,
            enableInterstitialPlayback: false,
            enableWorker: !isIos,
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
            if (cancelled || hlsRef.current !== hls) return;
            const startPos = reloadStartTimeRef.current;
            reloadStartTimeRef.current = null;
            const hiddenBlocked = typeof document !== "undefined" && document.hidden && !isInActivePip(v);
            if (activity.isActive() && !hiddenBlocked) {
              if (startPos !== null) hls.startLoad(startPos);
              else hls.startLoad();
            }
            if (autoPlay || startPos !== null) activity.play("manifest_autoplay", true);
          });
          hls.on(Hls.Events.FRAG_LOADED, () => {
            networkRecoverCountRef.current = 0;
          });
          hls.on(Hls.Events.FRAG_BUFFERED, () => {
            networkRecoverCountRef.current = 0;
            mediaRecoverCountRef.current = 0;
            setReady(true);
          });
          hls.on(Hls.Events.ERROR, (_e, data) => {
            if (!data.fatal) {
              if (
                !cancelled &&
                activity.isActive() &&
                !(typeof document !== "undefined" && document.hidden && !isInActivePip(v)) && (
                  data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR ||
                  data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR ||
                  data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT
                )
              ) {
                const now = Date.now();
                if (now - nonFatalRecoverAtRef.current >= 1500) {
                  nonFatalRecoverAtRef.current = now;
                  try {
                    hls.startLoad(v.currentTime || -1);
                  } catch { /* ignore */ }
                }
              }
              return;
            }

            if (!activity.isActive()) return;

            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              if (networkRecoverCountRef.current < 4) {
                networkRecoverCountRef.current += 1;
                const delay = 250 * networkRecoverCountRef.current;
                if (networkRecoverTimerRef.current !== null) window.clearTimeout(networkRecoverTimerRef.current);
                networkRecoverTimerRef.current = window.setTimeout(() => {
                  networkRecoverTimerRef.current = null;
                  if (!hlsRef.current || !activity.isActive()) return;
                  if (typeof document !== "undefined" && document.hidden && !isInActivePip(v)) return;
                  try {
                    hlsRef.current.startLoad(v.currentTime || -1);
                    if (!v.paused) activity.play("network_recover", true);
                  } catch { /* ignore */ }
                }, delay);
                return;
              }
              fatalHlsRef.current = true;
              try { hls.stopLoad(); } catch { /* ignore */ }
              onError?.(`${data.type}/${data.details}`);
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              if (mediaRecoverCountRef.current < 4) {
                const runMediaRecover = () => {
                  if (typeof document !== "undefined" && document.hidden && !isInActivePip(v)) return;
                  lastMediaRecoverRef.current = Date.now();
                  mediaRecoverCountRef.current += 1;
                  if (mediaRecoverCountRef.current === 2) hls.swapAudioCodec();
                  hls.recoverMediaError();
                  if (activity.isActive() && (!document.hidden || isInActivePip(v))) {
                    activity.play("media_recover", true);
                  }
                };
                const elapsed = Date.now() - lastMediaRecoverRef.current;
                if (elapsed >= 5000) {
                  if (mediaRecoverTimerRef.current !== null) {
                    window.clearTimeout(mediaRecoverTimerRef.current);
                    mediaRecoverTimerRef.current = null;
                  }
                  try { runMediaRecover(); } catch { /* ignore */ }
                } else if (mediaRecoverTimerRef.current === null) {
                  mediaRecoverTimerRef.current = window.setTimeout(() => {
                    mediaRecoverTimerRef.current = null;
                    if (!hlsRef.current || !activity.isActive()) return;
                    if (typeof document !== "undefined" && document.hidden && !isInActivePip(v)) return;
                    try { runMediaRecover(); } catch { /* ignore */ }
                  }, 5000 - elapsed);
                }
                return;
              }
              fatalHlsRef.current = true;
              try { hls.stopLoad(); } catch { /* ignore */ }
              onError?.(`${data.type}/${data.details}`);
            } else {
              fatalHlsRef.current = true;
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
      if (networkRecoverTimerRef.current !== null) {
        window.clearTimeout(networkRecoverTimerRef.current);
        networkRecoverTimerRef.current = null;
      }
      if (mediaRecoverTimerRef.current !== null) {
        window.clearTimeout(mediaRecoverTimerRef.current);
        mediaRecoverTimerRef.current = null;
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
  }, [src, reloadSeq, mediaBase]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { applyMuteState(muted); }, [muted]);
  useEffect(() => {
    if (videoRef.current) videoRef.current.volume = volume;
  }, [volume]);
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = rate;
  }, [rate]);

  const reapply = (v: HTMLVideoElement) => {
    v.volume = volume;
    v.muted = muted;
    v.playbackRate = rate;
  };

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return undefined;
    const onVideoResize = () => reportSizeAndDuration(v);
    v.addEventListener("resize", onVideoResize);
    return () => v.removeEventListener("resize", onVideoResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  const hasTransform = scale !== 1 || panX !== 0 || panY !== 0;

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
          if (!loop && !nearEndFiredRef.current && activity.isActive() && !v.seeking && v.duration > 5 && v.currentTime >= v.duration - 0.15) {
            nearEndFiredRef.current = true;
            onEnded?.();
          }
        }}
        onLoadedMetadata={(e) => {
          const v = e.target as HTMLVideoElement;
          reapply(v);
          if (reloadStartTimeRef.current !== null) {
            const target = reloadStartTimeRef.current;
            reloadStartTimeRef.current = null;
            if (target > 0 && Number.isFinite(v.duration) && v.duration > 0) {
              try { v.currentTime = Math.min(target, Math.max(0, v.duration - 0.15)); } catch { /* ignore */ }
            }
          }
          reportSizeAndDuration(v);
        }}
        onPlay={() => { if (activity.isActive()) onPlaying?.(); }}
        onPause={() => onPause?.()}
        onWaiting={() => {
          onWaiting?.();
        }}
        onPlaying={(e) => {
          setReady(true);
          networkRecoverCountRef.current = 0;
          mediaRecoverCountRef.current = 0;
          reportSizeAndDuration(e.target as HTMLVideoElement);
          if (activity.isActive()) onPlaying?.();
        }}
        onSeeking={() => onWaiting?.()}
        onSeeked={() => {
          const v = videoRef.current;
          onSeeked?.(Boolean(v ? v.paused : true));
          if (v && !v.paused && activity.isActive()) onPlaying?.();
        }}
        onError={(e) => {
          const v = e.currentTarget;
          const attrSrc = v.getAttribute("src") || "";
          if (!attrSrc || hlsRef.current || !activity.isActive()) return;
          // 无 .m3u8 扩展名的 HLS 流会先走 /seg；若原生 <video> 失败，轻量探测首块并自动切至 hls.js。
          const curSrc = srcRef.current;
          if (isSegmentUrl(attrSrc) && forceHlsForSrcRef.current !== curSrc && probingHlsRef.current !== curSrc) {
            probingHlsRef.current = curSrc;
            void fetch(attrSrc, { headers: { Range: "bytes=0-63" } })
              .then(async (res) => {
                const ctype = (res.headers.get("content-type") || "").toLowerCase();
                const head = (await res.text().catch(() => "")).replace(/^\uFEFF+/, "").trimStart();
                if (srcRef.current !== curSrc) return;
                if (ctype.includes("mpegurl") || head.startsWith("#EXTM3U")) {
                  forceHlsForSrcRef.current = curSrc;
                  reloadStartTimeRef.current = v.currentTime > 0 ? v.currentTime : null;
                  setReloadSeq((n) => n + 1);
                  return;
                }
                onError?.(v.error?.message || "视频加载失败");
              })
              .catch(() => {
                if (srcRef.current === curSrc) {
                  onError?.(v.error?.message || "视频加载失败");
                }
              })
              .finally(() => {
                if (probingHlsRef.current === curSrc) probingHlsRef.current = null;
              });
            return;
          }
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

export default WebVideoSurface;
