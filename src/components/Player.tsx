import React, { useCallback, useEffect, useReducer, useRef, useState } from "react";
import Hls from "hls.js";
import { fmtTime, isLocalMedia, isMobile, isPlaylistUrl, mediaUrl, platform } from "../api";
import { useStore } from "../store";
import { mediaResource, observeHls, usePlayerDiagnostics } from "../playbackDiagnostics";
import { usePlaybackActivity } from "../usePlaybackActivity";
import { useSeekInput } from "../useSeekInput";
import PlaybackLock from "./PlaybackLock";
import { ICompress, IExpand, ILockF, IPauseF, IPlayF, IVol, IVolMute } from "../icons";
import { INITIAL_MACHINE_STATE, playerStateReducer } from "../playerStateMachine";

type Props = {
  src: string;              // 原始 m3u8 地址
  poster?: string;          // 已处理好的封面地址（本地协议）
  autoPlay?: boolean;
  active?: boolean;
  muted?: boolean;
  loop?: boolean;
  onEnded?: () => void;
  onPlaying?: () => void;
  onTogglePlay?: (playing: boolean) => void;
  onToggleMute?: () => void;
  controls?: boolean;
  className?: string;
  diagnosticContext?: Record<string, unknown>;
};

export default function Player({
  src, poster, autoPlay, active = true, muted = false, loop = false, onEnded, onPlaying,
  onTogglePlay, onToggleMute, controls = true, className = "", diagnosticContext = {},
}: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const recoverCountRef = useRef(0);
  const mediaBase = useStore((s) => s.mediaBase);
  const { trace, requestSeek } = usePlayerDiagnostics(videoRef, hlsRef, { view: "post_detail", ...diagnosticContext, active, resource: mediaResource(src) });
  const activity = usePlaybackActivity(videoRef, hlsRef, { active, autoPlay: !!autoPlay, src, trace });
  const [machine, dispatchMachine] = useReducer(playerStateReducer, INITIAL_MACHINE_STATE);
  const playing = machine.status === "playing";
  const waiting = machine.status === "loading" || machine.status === "buffering";
  const errMsg = machine.status === "error" ? (machine.error || "播放异常") : "";
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [full, setFull] = useState(false);
  const [rate, setRate] = useState(1);
  const [controlsLocked, setControlsLocked] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [scrubbing, setScrubbing] = useState(false);
  const [touchPreview, setTouchPreview] = useState<number | null>(null);
  const touchScrubRef = useRef<{ active: boolean; target: number | null }>({ active: false, target: null });
  const hideTimerRef = useRef<number | null>(null);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    clearHideTimer();
    if (isMobile && playing && !scrubbing && !controlsLocked) {
      hideTimerRef.current = window.setTimeout(() => {
        setControlsVisible(false);
        hideTimerRef.current = null;
      }, 3000);
    }
  }, [clearHideTimer, controlsLocked, playing, scrubbing]);

  useEffect(() => {
    if (!isMobile) {
      clearHideTimer();
      return;
    }
    if (scrubbing) {
      setControlsVisible(true);
      clearHideTimer();
      return;
    }
    if (!playing || controlsLocked || !controlsVisible) {
      clearHideTimer();
      return;
    }
    clearHideTimer();
    hideTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false);
      hideTimerRef.current = null;
    }, 3000);
    return clearHideTimer;
  }, [clearHideTimer, controlsLocked, controlsVisible, playing, scrubbing]);

  const commitSeek = useCallback((target: number, input: string) => {
    const video = videoRef.current;
    if (!video || !activity.isActive()) return;
    requestSeek(target, input);
    dispatchMachine({ type: "SEEKING", target });
    if (hlsRef.current) {
      try { hlsRef.current.startLoad(target); } catch { /* ignore */ }
    }
    video.currentTime = target;
    trace("seek.assigned", { target });
    setTime(video.currentTime);
  }, [activity, requestSeek, trace]);

  const seek = useSeekInput({ time, duration, enabled: active && !controlsLocked, resetKey: src,
    onInteraction: (phase, input, target, pointerTarget) => {
      if (phase === "down") setScrubbing(true);
      else if (phase === "up" || phase === "cancel") setScrubbing(false);
      trace(`seek.input.${phase}`, { input, target, pointer_target: pointerTarget });
    },
    onSeek: (target, input) => commitSeek(target, `legacy_${input}`),
  });

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;
    const url = isLocalMedia(src) ? src : mediaUrl(src);
    if (!url) return;
    const isHlsSource = isPlaylistUrl(url) || /\.m3u8(\?|$)/i.test(src);
    const useHls = isHlsSource && Hls.isSupported();
    recoverCountRef.current = 0;
    dispatchMachine({ type: "LOAD_START" });
    trace("source.load", { engine: useHls ? "hls.js" : "native", auto_play: autoPlay });

    if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }

    if (useHls) {
      const hls = new Hls({
        // 禁用从插播/内容引导 JSON 派生直连 URL 的可选功能。
        interstitialsController: undefined,
        contentSteeringController: undefined,
        enableInterstitialPlayback: false,
        enableWorker: platform !== "ios",
        // Keep the same macOS seek workaround as the shared player.
        preferManagedMediaSource: false,
        autoStartLoad: false,
        lowLatencyMode: false,
        maxBufferLength: 10,
        maxMaxBufferLength: 18,
        backBufferLength: 6,
        maxBufferSize: 15 * 1024 * 1024,
        maxBufferHole: 0.5,
        nudgeOffset: 0.25,
        nudgeMaxRetry: 6,
        manifestLoadingTimeOut: 20000,
        manifestLoadingMaxRetry: 4,
        fragLoadingTimeOut: 25000,
        fragLoadingMaxRetry: 6,
        fragLoadingRetryDelay: 400,
      });
      hlsRef.current = hls;
      observeHls(hls, trace);
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (activity.isActive()) hls.startLoad();
        if (autoPlay) activity.play("manifest_autoplay", true);
      });
      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        recoverCountRef.current = 0;
      });
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) {
          if (
            data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR ||
            data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR
          ) {
            try { hls.startLoad(video.currentTime || -1); } catch { /* ignore */ }
          }
          return;
        }
        if (!activity.isActive()) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && recoverCountRef.current < 4) {
          recoverCountRef.current += 1;
          try { hls.startLoad(video.currentTime || -1); } catch { /* ignore */ }
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recoverCountRef.current < 4) {
          recoverCountRef.current += 1;
          try { hls.recoverMediaError(); video.play().catch(() => {}); } catch { /* ignore */ }
          return;
        }
        const detail = `${data.type}/${data.details}/${data.response?.code ?? ""}/${String(data.reason ?? "").slice(0, 80)}`;
        (window as unknown as { __hlsErr?: string }).__hlsErr = detail;
        dispatchMachine({ type: "ERROR", error: detail });
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else { hls.destroy(); hlsRef.current = null; }
      });
    } else {
      // Safari / 部分 WebView 原生支持 HLS
      video.src = url;
      if (autoPlay) activity.play("native_autoplay", true);
    }

    return () => {
      trace("source.cleanup");
      dispatchMachine({ type: "RESET" });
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
  }, [src, autoPlay, mediaBase]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const wasPlaying = !video.paused && !video.ended;
    if (!muted && video.volume <= 0) {
      video.volume = 0.7;
    }
    video.muted = muted;
    if (!muted && wasPlaying && activity.isActive()) {
      if (video.paused) {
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [muted]);

  useEffect(() => {
    const onFs = () => setFull(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const toggle = () => {
    const video = videoRef.current;
    if (!video) return;
    trace("toggle.request");
    if (video.paused) activity.play("toggle");
    else activity.pause("toggle");
  };

  const cycleRate = () => {
    const video = videoRef.current;
    if (!video) return;
    const next = rate === 1 ? 1.25 : rate === 1.25 ? 1.5 : rate === 1.5 ? 2 : 1;
    video.playbackRate = next;
    setRate(next);
  };

  const toggleFull = () => {
    const el = wrapRef.current;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen().catch(() => {});
  };

  const calcTouchTarget = (el: HTMLInputElement, clientX: number) => {
    const rect = el.getBoundingClientRect();
    const span = rect.width || 1;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / span));
    return ratio * (Number.isFinite(duration) && duration > 0 ? duration : 0);
  };

  const displayTime = touchPreview ?? seek.time;
  const pct = duration > 0 ? (displayTime / duration) * 100 : 0;

  return (
    <div ref={wrapRef} className={`relative bg-black overflow-hidden group ${className}`}>
      <div className="absolute inset-0" inert={controlsLocked}>
      <video
        ref={videoRef}
        poster={poster}
        playsInline
        webkit-playsinline="true"
        preload="auto"
        muted={muted}
        loop={loop}
        className="w-full h-full object-contain bg-black"
        onClick={() => {
          if (isMobile) {
            if (controlsVisible) {
              clearHideTimer();
              setControlsVisible(false);
            } else {
              revealControls();
            }
          } else {
            toggle();
          }
        }}
        onPlay={() => { if (activity.isActive()) { onTogglePlay?.(true); } }}
        onPause={() => { dispatchMachine({ type: "PAUSE" }); onTogglePlay?.(false); }}
        onWaiting={() => dispatchMachine({ type: "WAITING" })}
        onPlaying={() => { if (activity.isActive()) { dispatchMachine({ type: "PLAYING" }); onPlaying?.(); } }}
        onSeeked={() => dispatchMachine({ type: "SEEKED" })}
        onTimeUpdate={(e) => setTime((e.target as HTMLVideoElement).currentTime)}
        onLoadedMetadata={(e) => setDuration((e.target as HTMLVideoElement).duration || 0)}
        onError={(e) => {
          const v = e.currentTarget;
          if (!v.getAttribute("src") || hlsRef.current || !activity.isActive()) return;
          dispatchMachine({ type: "ERROR", error: v.error?.message || "视频加载失败" });
        }}
        onEnded={() => { if (activity.isActive()) onEnded?.(); }}
      />

      {errMsg && (
        <div className="absolute left-2 top-2 z-30 max-w-[80%] rounded bg-black/70 px-2 py-1 text-[10px] leading-tight text-red-300 break-all">
          {errMsg}
        </div>
      )}

      {waiting && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="w-9 h-9 spinner" />
        </div>
      )}

      {!playing && !waiting && (
        <button onClick={() => { revealControls(); toggle(); }} aria-label="播放"
          className="absolute inset-0 flex items-center justify-center">
          <span className="w-16 h-16 rounded-full bg-black/45 backdrop-blur-sm flex items-center justify-center elev-2 pressable">
            <IPlayF size={26} className="text-white ml-0.5" />
          </span>
        </button>
      )}

      {controls && (
        <div
          className={`absolute inset-x-0 bottom-0 px-3 pb-2 pt-8 transition-opacity ${
            isMobile
              ? controlsVisible || scrubbing
                ? "opacity-100 pointer-events-auto"
                : "opacity-0 pointer-events-none"
              : scrubbing
                ? "opacity-100"
                : "opacity-0 group-hover:opacity-100"
          }`}
          style={{ background: "linear-gradient(0deg, rgba(0, 0, 0, 0.80) 0%, rgba(0, 0, 0, 0) 100%)" }}
        >
          <input aria-label="播放进度" type="range" {...seek.inputProps}
            value={Math.max(0, Math.min(displayTime, Number.isFinite(duration) && duration > 0 ? duration : 0))}
            className="hg-range w-full" style={{ ...seek.inputProps.style, "--fill": `${pct}%` } as React.CSSProperties}
            onPointerDown={(e) => { if (e.pointerType === "touch") return; seek.inputProps.onPointerDown(e); }}
            onPointerMove={(e) => { if (e.pointerType === "touch") return; seek.inputProps.onPointerMove(e); }}
            onPointerUp={(e) => { if (e.pointerType === "touch") return; seek.inputProps.onPointerUp(e); }}
            onPointerCancel={(e) => { if (e.pointerType === "touch") return; seek.inputProps.onPointerCancel(); }}
            onTouchStart={(e) => {
              if (!active || controlsLocked || !Number.isFinite(duration) || duration <= 0 || !e.touches.length) return;
              e.stopPropagation();
              const target = calcTouchTarget(e.currentTarget, e.touches[0].clientX);
              touchScrubRef.current = { active: true, target };
              clearHideTimer();
              setControlsVisible(true);
              setScrubbing(true);
              setTouchPreview(target);
              trace("seek.input.down", { input: "touch", target });
            }}
            onTouchMove={(e) => {
              if (!touchScrubRef.current.active || !e.touches.length) return;
              e.stopPropagation();
              const target = calcTouchTarget(e.currentTarget, e.touches[0].clientX);
              touchScrubRef.current.target = target;
              setTouchPreview(target);
            }}
            onTouchEnd={(e) => {
              if (!touchScrubRef.current.active) return;
              e.stopPropagation();
              const touch = e.changedTouches[0];
              const target = touch ? calcTouchTarget(e.currentTarget, touch.clientX) : (touchScrubRef.current.target ?? time);
              touchScrubRef.current = { active: false, target: null };
              setTouchPreview(null);
              setScrubbing(false);
              trace("seek.input.up", { input: "touch", target });
              commitSeek(target, "legacy_touch");
            }}
            onTouchCancel={(e) => {
              if (!touchScrubRef.current.active) return;
              e.stopPropagation();
              touchScrubRef.current = { active: false, target: null };
              setTouchPreview(null);
              setScrubbing(false);
            }}
          />
          <div className="flex items-center gap-3 mt-1 text-white">
            <button onClick={() => { revealControls(); toggle(); }} aria-label={playing ? "暂停" : "播放"} className="pressable">
              {playing ? <IPauseF size={16} /> : <IPlayF size={16} />}
            </button>
            <button onClick={() => { revealControls(); onToggleMute?.(); }} aria-label={muted ? "取消静音" : "静音"} className="pressable">
              {muted ? <IVolMute size={16} /> : <IVol size={16} />}
            </button>
            <span className="text-[11px] tabular-nums text-white/85">{fmtTime(displayTime)} / {fmtTime(duration)}</span>
            <div className="flex-1" />
            <button onClick={() => setControlsLocked(true)} aria-label="锁定播放控制" title="锁定播放控制" aria-pressed={false} className="pressable">
              <ILockF size={16} />
            </button>
            <button onClick={() => { revealControls(); cycleRate(); }} className="text-[11px] font-bold text-white/85 pressable tabular-nums">{rate}x</button>
            <button onClick={() => { revealControls(); toggleFull(); }} aria-label="全屏" className="pressable">
              {full ? <ICompress size={16} /> : <IExpand size={16} />}
            </button>
          </div>
        </div>
      )}
      </div>
      {controlsLocked && <PlaybackLock active={active} onUnlock={() => setControlsLocked(false)} />}
    </div>
  );
}
