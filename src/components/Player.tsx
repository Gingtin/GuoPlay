import React, { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { fmtTime, isMobile } from "../api";
import { useStore } from "../store";
import { pushBackHandler } from "../back";
import { getPlaybackCapabilities } from "../player/types";
import { useSeekInput } from "../useSeekInput";
import PlaybackLock from "./PlaybackLock";
import VideoSurface, { type VideoHandle } from "./VideoSurface";
import { ICompress, IExpand, ILockF, IPauseF, IPlayF, IVol, IVolMute } from "../icons";
import { INITIAL_MACHINE_STATE, playerStateReducer } from "../playerStateMachine";

type Props = {
  src: string;
  poster?: string;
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

/** 通用内嵌轻量播放器：复用统一 VideoSurface 内核，服务于帖子详情等独立播放区 */
export default function Player({
  src,
  poster,
  autoPlay,
  active = true,
  muted = false,
  loop = false,
  onEnded,
  onPlaying,
  onTogglePlay,
  onToggleMute,
  controls = true,
  className = "",
  diagnosticContext = {},
}: Props) {
  const globalVolume = useStore((s) => s.volume);
  const surfaceRef = useRef<VideoHandle>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [machine, dispatchMachine] = useReducer(playerStateReducer, INITIAL_MACHINE_STATE);
  const playing = machine.status === "playing";
  const waiting = machine.status === "loading" || machine.status === "buffering";
  const errMsg = machine.status === "error" ? (machine.error || "播放异常") : "";
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [vsize, setVsize] = useState({ w: 0, h: 0 });
  const [full, setFull] = useState(false);
  const [media3Full, setMedia3Full] = useState(false);
  const [vpLandscape, setVpLandscape] = useState(
    () => typeof window !== "undefined" && window.innerWidth > window.innerHeight,
  );
  const [rate, setRate] = useState(1);
  const [controlsLocked, setControlsLocked] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [scrubbing, setScrubbing] = useState(false);
  const [touchPreview, setTouchPreview] = useState<number | null>(null);
  const touchScrubRef = useRef<{ active: boolean; target: number | null }>({ active: false, target: null });
  const touchPreviewRafRef = useRef<number | null>(null);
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

  useEffect(() => {
    if (!src) return;
    if (touchPreviewRafRef.current !== null) {
      cancelAnimationFrame(touchPreviewRafRef.current);
      touchPreviewRafRef.current = null;
    }
    touchScrubRef.current = { active: false, target: null };
    setTouchPreview(null);
    setScrubbing(false);
    setVsize({ w: 0, h: 0 });
    setTime(0);
    setDuration(0);
    dispatchMachine({ type: "LOAD_START" });
  }, [src]);

  useEffect(() => () => {
    if (touchPreviewRafRef.current !== null) {
      cancelAnimationFrame(touchPreviewRafRef.current);
      touchPreviewRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    const onFs = () => setFull(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  useEffect(() => {
    const onViewport = () => setVpLandscape(window.innerWidth > window.innerHeight);
    window.addEventListener("resize", onViewport);
    window.addEventListener("orientationchange", onViewport);
    return () => {
      window.removeEventListener("resize", onViewport);
      window.removeEventListener("orientationchange", onViewport);
    };
  }, []);

  const isLandscapeVideo = vsize.w > vsize.h && vsize.h > 0;
  const rotated = media3Full && isLandscapeVideo && !vpLandscape;
  const effectiveFull = full || media3Full;

  const enterMedia3Full = useCallback(() => {
    setMedia3Full(true);
    if (isLandscapeVideo) {
      invoke("set_orientation", { landscape: true }).catch(() => {});
      try {
        (screen.orientation as unknown as { lock?: (o: string) => Promise<void> })?.lock?.("landscape")?.catch(() => {});
      } catch { /* ignore */ }
    }
  }, [isLandscapeVideo]);

  const exitMedia3Full = useCallback(() => {
    setMedia3Full(false);
    invoke("set_orientation", { landscape: false }).catch(() => {});
    try { screen.orientation?.unlock?.(); } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (!media3Full) return undefined;
    return pushBackHandler(() => {
      exitMedia3Full();
      return true;
    });
  }, [media3Full, exitMedia3Full]);

  useEffect(() => {
    if (!active && media3Full) exitMedia3Full();
  }, [active, media3Full, exitMedia3Full]);

  const media3FullRef = useRef(false);
  media3FullRef.current = media3Full;

  useEffect(() => () => {
    if (media3FullRef.current) {
      invoke("set_orientation", { landscape: false }).catch(() => {});
    }
  }, []);

  const commitSeek = useCallback((target: number, input: string) => {
    if (!surfaceRef.current || !active) return;
    dispatchMachine({ type: "SEEKING", target });
    surfaceRef.current.seek(target, input);
    setTime(surfaceRef.current.el()?.currentTime ?? target);
  }, [active]);

  const seek = useSeekInput({
    time,
    duration,
    enabled: active && !controlsLocked,
    resetKey: src,
    onInteraction: (phase, input, target, pointerTarget) => {
      if (phase === "down") setScrubbing(true);
      else if (phase === "up" || phase === "cancel") setScrubbing(false);
      surfaceRef.current?.trace(`seek.input.${phase}`, { input, target, pointer_target: pointerTarget });
    },
    onSeek: (target, input) => commitSeek(target, `legacy_${input}`),
  });

  const toggle = () => surfaceRef.current?.toggle();

  const cycleRate = () => {
    const next = rate === 1 ? 1.25 : rate === 1.25 ? 1.5 : rate === 1.5 ? 2 : 1;
    setRate(next);
    surfaceRef.current?.rate(next);
  };

  const toggleFull = () => {
    const backend = surfaceRef.current?.capabilities().backend ?? getPlaybackCapabilities().backend;
    if (backend === "android-media3" || isMobile) {
      if (media3Full) exitMedia3Full();
      else enterMedia3Full();
      return;
    }
    const el = wrapRef.current;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen().catch(() => {});
  };

  const calcTouchTarget = (el: HTMLInputElement, clientX: number, clientY: number) => {
    const rect = el.getBoundingClientRect();
    const span = (rotated ? rect.height : rect.width) || 1;
    const raw = rotated ? (clientY - rect.top) / span : (clientX - rect.left) / span;
    const ratio = Math.max(0, Math.min(1, raw));
    return ratio * (Number.isFinite(duration) && duration > 0 ? duration : 0);
  };

  const displayTime = touchPreview ?? seek.time;
  const pct = duration > 0 ? (displayTime / duration) * 100 : 0;

  return (
    <div
      ref={wrapRef}
      className={`${
        media3Full ? (rotated ? "fs-landscape z-50" : "fixed inset-0 z-50 fs-immersive") : `relative ${className}`
      } bg-black overflow-hidden group`}
    >
      <div className="absolute inset-0" inert={controlsLocked}>
        <VideoSurface
          ref={surfaceRef}
          src={src}
          poster={poster}
          autoPlay={!!autoPlay}
          active={active}
          muted={muted}
          volume={globalVolume}
          rate={rate}
          loop={loop}
          fit="contain"
          diagnosticContext={{ view: "post_detail", ...diagnosticContext }}
          onSize={(w, h) => setVsize({ w, h })}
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
          onTime={(t) => setTime(t)}
          onDuration={(d) => setDuration(d)}
          onPlaying={() => {
            dispatchMachine({ type: "PLAYING" });
            onTogglePlay?.(true);
            onPlaying?.();
          }}
          onPause={() => {
            dispatchMachine({ type: "PAUSE" });
            onTogglePlay?.(false);
          }}
          onWaiting={() => dispatchMachine({ type: "WAITING" })}
          onSeeked={(isPaused) => dispatchMachine({ type: "SEEKED", paused: isPaused })}
          onError={(msg) => dispatchMachine({ type: "ERROR", error: msg })}
          onEnded={onEnded}
        />

        {errMsg && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 bg-black/72 backdrop-blur-xs p-4 text-center">
            <div className="text-[12.5px] font-semibold text-white">视频加载失败</div>
            <div className="text-[10.5px] text-white/65 max-w-[240px] break-all">{errMsg}</div>
            <button
              type="button"
              onClick={() => { dispatchMachine({ type: "RETRY" }); surfaceRef.current?.reload(); }}
              className="mt-1 px-4 h-8 rounded-full bg-primary text-on-primary text-[12px] font-semibold pressable"
            >
              重新加载
            </button>
          </div>
        )}

        {waiting && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="w-9 h-9 spinner" />
          </div>
        )}

        {!playing && !waiting && !errMsg && (
          <button
            onClick={() => {
              revealControls();
              toggle();
            }}
            aria-label="播放"
            className="absolute inset-0 flex items-center justify-center"
          >
            <span className="w-16 h-16 rounded-full bg-black/45 backdrop-blur-sm flex items-center justify-center elev-2 pressable">
              <IPlayF size={26} className="text-white ml-0.5" />
            </span>
          </button>
        )}

        {controls && (
          <div
            className={`absolute inset-x-0 bottom-0 pt-8 transition-opacity ${
              isMobile
                ? controlsVisible || scrubbing
                  ? "opacity-100 pointer-events-auto"
                  : "opacity-0 pointer-events-none"
                : scrubbing
                  ? "opacity-100"
                  : "opacity-0 group-hover:opacity-100"
            }`}
            style={{
              paddingLeft: media3Full && !rotated ? "max(18px, var(--sal, 0px))" : "18px",
              paddingRight: media3Full && !rotated ? "max(18px, var(--sar, 0px))" : "18px",
              paddingBottom: media3Full && !rotated ? "calc(var(--sab, 0px) + 10px)" : "10px",
              background: "linear-gradient(0deg, rgba(0, 0, 0, 0.80) 0%, rgba(0, 0, 0, 0) 100%)",
            }}
          >
            <input
              aria-label="播放进度"
              type="range"
              {...seek.inputProps}
              value={Math.max(0, Math.min(displayTime, Number.isFinite(duration) && duration > 0 ? duration : 0))}
              className="hg-range w-full"
              style={{ ...seek.inputProps.style, "--fill": `${pct}%` } as React.CSSProperties}
              onChange={(e) => {
                if (touchScrubRef.current.active) return;
                seek.inputProps.onChange(e);
              }}
              onPointerDown={(e) => {
                if (e.pointerType === "touch") return;
                seek.inputProps.onPointerDown(e);
              }}
              onPointerMove={(e) => {
                if (e.pointerType === "touch") return;
                seek.inputProps.onPointerMove(e);
              }}
              onPointerUp={(e) => {
                if (e.pointerType === "touch") return;
                seek.inputProps.onPointerUp(e);
              }}
              onPointerCancel={() => seek.inputProps.onPointerCancel()}
              onTouchStart={(e) => {
                if (!active || controlsLocked || !Number.isFinite(duration) || duration <= 0 || !e.touches.length) return;
                e.stopPropagation();
                const target = calcTouchTarget(e.currentTarget, e.touches[0].clientX, e.touches[0].clientY);
                touchScrubRef.current = { active: true, target };
                clearHideTimer();
                setControlsVisible(true);
                setScrubbing(true);
                setTouchPreview(target);
                surfaceRef.current?.trace("seek.input.down", { input: "touch", target });
              }}
              onTouchMove={(e) => {
                if (!touchScrubRef.current.active || !e.touches.length) return;
                e.stopPropagation();
                const target = calcTouchTarget(e.currentTarget, e.touches[0].clientX, e.touches[0].clientY);
                touchScrubRef.current.target = target;
                if (touchPreviewRafRef.current === null) {
                  touchPreviewRafRef.current = requestAnimationFrame(() => {
                    touchPreviewRafRef.current = null;
                    if (touchScrubRef.current.active) setTouchPreview(touchScrubRef.current.target);
                  });
                }
              }}
              onTouchEnd={(e) => {
                if (!touchScrubRef.current.active) return;
                e.stopPropagation();
                if (touchPreviewRafRef.current !== null) { cancelAnimationFrame(touchPreviewRafRef.current); touchPreviewRafRef.current = null; }
                const touch = e.changedTouches[0];
                const target = touch ? calcTouchTarget(e.currentTarget, touch.clientX, touch.clientY) : (touchScrubRef.current.target ?? time);
                touchScrubRef.current = { active: false, target: null };
                setTouchPreview(null);
                setScrubbing(false);
                surfaceRef.current?.trace("seek.input.up", { input: "touch", target });
                commitSeek(target, "legacy_touch");
              }}
              onTouchCancel={() => {
                if (touchPreviewRafRef.current !== null) { cancelAnimationFrame(touchPreviewRafRef.current); touchPreviewRafRef.current = null; }
                if (!touchScrubRef.current.active) return;
                touchScrubRef.current = { active: false, target: null };
                setTouchPreview(null);
                setScrubbing(false);
              }}
            />
            <div className="flex items-center gap-3 mt-1 text-white">
              <button
                onClick={() => {
                  revealControls();
                  toggle();
                }}
                aria-label={playing ? "暂停" : "播放"}
                className="pressable"
              >
                {playing ? <IPauseF size={16} /> : <IPlayF size={16} />}
              </button>
              <button
                onClick={() => {
                  revealControls();
                  onToggleMute?.();
                }}
                aria-label={muted ? "取消静音" : "静音"}
                className="pressable"
              >
                {muted ? <IVolMute size={16} /> : <IVol size={16} />}
              </button>
              <span className="text-[11px] tabular-nums text-white/85">
                {fmtTime(displayTime)} / {fmtTime(duration)}
              </span>
              <div className="flex-1" />
              <button
                onClick={() => setControlsLocked(true)}
                aria-label="锁定播放控制"
                title="锁定播放控制"
                aria-pressed={false}
                className="pressable"
              >
                <ILockF size={16} />
              </button>
              <button
                onClick={() => {
                  revealControls();
                  cycleRate();
                }}
                className="text-[11px] font-bold text-white/85 pressable tabular-nums"
              >
                {rate}x
              </button>
              <button
                onClick={() => {
                  revealControls();
                  toggleFull();
                }}
                aria-label={effectiveFull ? "退出全屏" : "全屏"}
                className="pressable"
              >
                {effectiveFull ? <ICompress size={16} /> : <IExpand size={16} />}
              </button>
            </div>
          </div>
        )}
      </div>
      {controlsLocked && <PlaybackLock active={active} onUnlock={() => setControlsLocked(false)} />}
    </div>
  );
}
