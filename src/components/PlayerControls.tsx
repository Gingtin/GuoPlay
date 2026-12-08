import { useEffect, useRef, useState } from "react";
import { fmtTime } from "../api";
import { usePlaybackProgress } from "../playbackStore";
import { useSeekInput } from "../useSeekInput";
import { ICheck, IClock, ICompress, IExpand, ILockF, INext, IPauseF, IPip, IPlayF, ITheater, IVol, IVolMute } from "../icons";

type Props = {
  paused: boolean;
  time?: number;
  duration?: number;
  buffered?: number;
  rate: number;
  muted: boolean;
  volume: number;
  theater?: boolean;
  fullscreen?: boolean;
  visible?: boolean;
  seekEnabled?: boolean;
  seekKey?: string;
  nextDisabled?: boolean;
  nextTitle?: string;
  onToggle: () => void;
  onSeek: (t: number, source?: string) => void;
  onSeekInteraction?: (phase: string, input: string, target: number, pointerTarget?: number) => void;
  onRate: (r: number) => void;
  onMute: () => void;
  onVolume: (v: number) => void;
  onPip: () => void;
  onLock: () => void;
  onTheater?: () => void;
  onFullscreen: () => void;
  onNext?: () => void;
  sleepTimerMinutes?: number | null;
  sleepTimerDeadline?: number | null;
  onSleepTimer?: (minutes: number | null) => void;
};

const clock = (s: number) => fmtTime(Math.max(0, s || 0)).padStart(5, "0");

export default function PlayerControls({
  paused, time, duration, buffered, rate, muted, volume, theater = false, fullscreen = false,
  visible = true, seekEnabled = true, seekKey, nextDisabled = false, nextTitle = "下一个", onToggle, onSeek, onSeekInteraction, onRate, onMute, onVolume, onPip, onLock, onTheater, onFullscreen, onNext, sleepTimerMinutes = null, sleepTimerDeadline = null, onSleepTimer,
}: Props) {
  const storeProgress = usePlaybackProgress();
  const effectiveTime = time ?? storeProgress.time;
  const effectiveDuration = duration ?? storeProgress.duration;
  const effectiveBuffered = buffered ?? storeProgress.buffered;

  const [openMenu, setOpenMenu] = useState<"none" | "speed" | "sleep">("none");
  const speedOpen = openMenu === "speed";
  const sleepOpen = openMenu === "sleep";
  const boxRef = useRef<HTMLDivElement>(null);
  const seek = useSeekInput({ time: effectiveTime, duration: effectiveDuration, enabled: seekEnabled, resetKey: seekKey, onInteraction: onSeekInteraction,
    onSeek: (target, input) => onSeek(target, `desktop_${input}`) });
  const pct = effectiveDuration ? Math.min(100, (seek.time / effectiveDuration) * 100) : 0;
  const sleepLabel = sleepTimerMinutes === -1
    ? "本集停"
    : sleepTimerDeadline !== null
      ? `${Math.max(1, Math.ceil((sleepTimerDeadline - Date.now()) / 60000))}m`
      : "";

  useEffect(() => {
    if (openMenu === "none") return;
    const outside = (e: PointerEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpenMenu("none"); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [openMenu]);

  return (
    <div ref={boxRef} className={`desktop-controls ${fullscreen ? "is-fullscreen" : ""} ${visible ? "" : "is-hidden"}`}
      onPointerDown={(e) => e.stopPropagation()}>
      <div className={`desktop-seek ${seekEnabled ? "is-seekable" : ""}`}>
        <div className="desktop-seek-track">
          <span className="desktop-seek-buffer" style={{ width: `${Math.min(1, effectiveBuffered) * 100}%` }} />
          <span className="desktop-seek-played" style={{ width: `${pct}%` }} />
        </div>
        <input aria-label="播放进度" type="range" {...seek.inputProps} />
      </div>

      <div className="desktop-control-row">
        <button className="player-control primary-play" aria-label={paused ? "播放" : "暂停"} data-tooltip={paused ? "播放 Space" : "暂停 Space"} onClick={onToggle}>
          {paused ? <IPlayF size={19} /> : <IPauseF size={18} />}
        </button>
        {onNext && (
          <button className="player-control" aria-label={nextTitle} data-tooltip={nextTitle} disabled={nextDisabled} onClick={onNext}>
            <INext size={18} strokeWidth={1.7} />
          </button>
        )}
        <span className="player-timecode"><span>{clock(seek.time)}</span><span className="player-time-separator">/</span>{clock(effectiveDuration)}</span>
        <div className="player-control-spacer" />
        <div className="player-speed-slot">
          <button className={`player-control player-speed ${rate !== 1 ? "is-on" : ""}`} aria-label="倍速" aria-expanded={speedOpen}
            data-tooltip="播放速度" onClick={() => setOpenMenu((m) => (m === "speed" ? "none" : "speed"))}>
            {Number.isInteger(rate) ? rate.toFixed(1) : rate}x
          </button>
          {speedOpen && (
            <div className="player-speed-menu" role="menu">
              <span className="player-menu-title">播放速度</span>
              {[0.5, 0.75, 1, 1.25, 1.5, 2].map((v) => (
                <button key={v} role="menuitemradio" aria-checked={rate === v} onClick={() => { onRate(v); setOpenMenu("none"); }}>
                  <span>{v === 1 ? "正常" : `${v}x`}</span>{rate === v && <ICheck size={14} />}
                </button>
              ))}
            </div>
          )}
        </div>
        {onSleepTimer && (
          <div className="player-speed-slot">
            <button className={`player-control gap-1 ${sleepTimerMinutes !== null ? "is-on" : ""}`} aria-label="睡眠定时" aria-expanded={sleepOpen}
              data-tooltip="睡眠定时" onClick={() => setOpenMenu((m) => (m === "sleep" ? "none" : "sleep"))}>
              <IClock size={16} strokeWidth={1.7} />
              {sleepLabel && <span className="text-[11px] font-semibold tabular-nums">{sleepLabel}</span>}
            </button>
            {sleepOpen && (
              <div className="player-speed-menu" role="menu">
                <span className="player-menu-title">睡眠定时</span>
                {([
                  [null, "关闭"],
                  [15, "15 分钟"],
                  [30, "30 分钟"],
                  [45, "45 分钟"],
                  [60, "60 分钟"],
                  [-1, "本集播完"],
                ] as const).map(([val, label]) => (
                  <button key={String(val)} role="menuitemradio" aria-checked={sleepTimerMinutes === val}
                    onClick={() => { onSleepTimer(val); setOpenMenu("none"); }}>
                    <span>{label}</span>{sleepTimerMinutes === val && <ICheck size={14} />}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="player-volume">
          <button className="player-control" aria-label={muted ? "开启声音" : "静音"} data-tooltip="静音 M" onClick={onMute}>
            {muted || volume === 0 ? <IVolMute size={20} strokeWidth={1.6} /> : <IVol size={20} strokeWidth={1.6} />}
          </button>
          <div className="player-volume-slider">
            <input aria-label="音量" type="range" min={0} max={1} step={0.01} value={muted ? 0 : volume}
              style={{ "--fill": `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}
              onChange={(e) => onVolume(Number(e.target.value))} />
          </div>
        </div>
        <button className="player-control" aria-label="画中画" data-tooltip="画中画" onClick={onPip}><IPip size={20} strokeWidth={1.6} /></button>
        <button className="player-control" aria-label="锁定播放控制" aria-pressed={false} data-tooltip="锁定播放控制" onClick={onLock}><ILockF size={18} /></button>
        {!fullscreen && onTheater && (
          <button className={`player-control ${theater ? "is-on" : ""}`} aria-label="影院模式" aria-pressed={theater}
            data-tooltip="影院模式 T" onClick={onTheater}><ITheater size={20} strokeWidth={1.6} /></button>
        )}
        <button className="player-control" aria-label={fullscreen ? "退出全屏" : "全屏"} data-tooltip={fullscreen ? "退出全屏 Esc" : "全屏 F"} onClick={onFullscreen}>
          {fullscreen ? <ICompress size={19} strokeWidth={1.6} /> : <IExpand size={19} strokeWidth={1.6} />}
        </button>
      </div>
    </div>
  );
}
