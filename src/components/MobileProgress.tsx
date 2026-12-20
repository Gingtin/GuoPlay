import React, { useEffect, useRef, useState } from "react";
import { fmtTime } from "../api";
import { usePlaybackProgress } from "../playbackStore";
import { IBack, IBoltF, IList, INext, IPauseF, IPlayF } from "../icons";

function useMobileBarScrub({
  duration,
  rotated,
  onInteract,
  onSeek,
  onTrace,
}: {
  duration: number;
  rotated?: boolean;
  onInteract?: () => void;
  onSeek: (target: number) => void;
  onTrace?: (event: string, data?: Record<string, unknown>) => void;
}) {
  const [barPct, setBarPct] = useState<number | null>(null);
  const activePointerId = useRef<number | null>(null);
  const lastPctRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingPctRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const barPctAt = (barEl: HTMLElement | null, clientX: number, clientY: number) => {
    const r = barEl?.getBoundingClientRect();
    if (!r) return null;
    const span = rotated ? r.height : r.width;
    if (!span) return null;
    const raw = rotated ? (clientY - r.top) / span : (clientX - r.left) / span;
    return Math.max(0, Math.min(1, raw));
  };

  const updatePct = (barEl: HTMLElement | null, clientX: number, clientY: number) => {
    const pct = barPctAt(barEl, clientX, clientY);
    if (pct == null) return null;
    lastPctRef.current = pct;
    pendingPctRef.current = pct;
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (pendingPctRef.current !== null) setBarPct(pendingPctRef.current);
      });
    }
    return pct;
  };

  const onBarDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerId.current !== null || e.button !== 0) return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 0;
    if (vw > 0 && (e.clientX <= 16 || e.clientX >= vw - 16)) return;
    e.stopPropagation();
    onInteract?.();
    onTrace?.("seek.input.down", { input: "mobile_bar" });
    activePointerId.current = e.pointerId;
    const el = e.currentTarget as HTMLElement;
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    updatePct(el, e.clientX, e.clientY);
  };

  const onBarMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerId.current !== e.pointerId) return;
    e.stopPropagation();
    onInteract?.();
    onTrace?.("seek.input.move", { input: "mobile_bar" });
    updatePct(e.currentTarget as HTMLElement, e.clientX, e.clientY);
  };

  const onBarUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerId.current !== e.pointerId) return;
    activePointerId.current = null;
    if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
    pendingPctRef.current = null;
    e.stopPropagation();
    onInteract?.();
    const el = e.currentTarget as HTMLElement;
    try { if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    const pct = barPctAt(el, e.clientX, e.clientY) ?? lastPctRef.current;
    lastPctRef.current = null;
    setBarPct(null);
    if (pct != null && duration > 0) {
      const target = Math.max(0, Math.min(duration - 0.15, pct * duration));
      onTrace?.("seek.input.up", { input: "mobile_bar", target });
      onSeek(target);
    }
  };

  const onBarCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerId.current !== e.pointerId) return;
    activePointerId.current = null;
    if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
    pendingPctRef.current = null;
    e.stopPropagation();
    lastPctRef.current = null;
    setBarPct(null);
    onTrace?.("seek.input.cancel", { input: "mobile_bar" });
  };

  return {
    barPct,
    barProps: {
      onPointerDown: onBarDown,
      onPointerMove: onBarMove,
      onPointerUp: onBarUp,
      onPointerCancel: onBarCancel,
      onLostPointerCapture: onBarCancel,
    },
  };
}

type MobileFeedMiniBarProps = {
  duration: number;
  rotated?: boolean;
  paused?: boolean;
  onInteract?: () => void;
  onTogglePlay?: () => void;
  onSeek: (target: number) => void;
  onTrace?: (event: string, data?: Record<string, unknown>) => void;
};

export function MobileFeedMiniBar({ duration, rotated, paused = false, onInteract, onTogglePlay, onSeek, onTrace }: MobileFeedMiniBarProps) {
  const { time } = usePlaybackProgress();
  const { barPct, barProps } = useMobileBarScrub({ duration, rotated, onInteract, onSeek, onTrace });

  const rawProgress = barPct ?? (Number.isFinite(duration) && duration > 0 ? time / duration : 0);
  const barProgress = Math.max(0, Math.min(1, rawProgress));

  return (
    <div className="flex items-center gap-2.5 px-4" style={{ height: 32 }}>
      {onTogglePlay && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onTogglePlay();
          }}
          className="shrink-0 w-8 h-8 rounded-full flex items-center justify-center bg-black/50 hover:bg-black/65 backdrop-blur-md text-white border border-white/15 active:scale-90 transition-all pressable"
          aria-label={paused ? "播放" : "暂停"}
          title={paused ? "播放" : "暂停"}
        >
          {paused ? <IPlayF size={14} className="ml-0.5 text-primary" /> : <IPauseF size={13} className="text-white" />}
        </button>
      )}

      {/* 进度拖动槽 */}
      <div
        className="flex-1 relative h-full flex items-center cursor-pointer"
        style={{ touchAction: "none" }}
        {...barProps}
      >
        <div
          className={`relative w-full rounded-full transition-all ${barPct !== null ? "h-[5px]" : "h-[3px]"}`}
          style={{ background: "rgba(255,255,255,.26)" }}
        >
          <div
            className="h-full rounded-full bg-primary"
            style={{ width: `${barProgress * 100}%`, transition: barPct !== null ? "none" : "width .25s linear" }}
          />
          {/* 拖动手柄白点 */}
          <span
            className="absolute top-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-white shadow-sm transition-transform pointer-events-none"
            style={{
              left: `calc(${barProgress * 100}% - 7px)`,
              transform: barPct !== null ? "scale(1.25)" : "scale(0.85)",
            }}
          />
        </div>

        {barPct !== null && (
          <div className="absolute left-1/2 -translate-x-1/2 -top-8 px-2.5 py-1 rounded-md hg-chip-strong backdrop-blur-md text-[12px] font-bold tabular-nums whitespace-nowrap shadow-md">
            {fmtTime(barPct * (duration || 0))} / {fmtTime(duration)}
          </div>
        )}
      </div>

      {/* 实时时间码 */}
      <span className="shrink-0 text-[11px] font-semibold text-white/90 tabular-nums drop-shadow-sm select-none">
        {fmtTime(barPct !== null ? barPct * (duration || 0) : time)} / {fmtTime(duration)}
      </span>
    </div>
  );
}

type MobileFullscreenControlsProps = {
  rotated: boolean;
  vpLandscape: boolean;
  title?: string;
  episodeLabel?: string;
  zoomScale?: number;
  duration: number;
  paused: boolean;
  rate: number;
  effRate: number;
  speedLock: boolean;
  visible?: boolean;
  hasEpisodes?: boolean;
  hasNext?: boolean;
  setSpeedLock: (v: boolean) => void;
  setRate: (r: number) => void;
  onTogglePlay: () => void;
  onSeek: (target: number) => void;
  onOpenEpisodes?: () => void;
  onNext?: () => void;
  onExitFs?: () => void;
  onResetZoom?: () => void;
  onInteract?: () => void;
  onTrace?: (event: string, data?: Record<string, unknown>) => void;
};

export function MobileFullscreenControls({
  rotated, vpLandscape, title, episodeLabel, zoomScale = 1, duration, paused, rate, effRate, speedLock,
  visible = true, hasEpisodes = false, hasNext = false,
  setSpeedLock, setRate, onTogglePlay, onSeek, onOpenEpisodes, onNext, onExitFs, onResetZoom, onInteract, onTrace,
}: MobileFullscreenControlsProps) {
  const { time } = usePlaybackProgress();
  const { barPct, barProps } = useMobileBarScrub({ duration, rotated, onInteract, onSeek, onTrace });

  const rawProgress = barPct ?? (Number.isFinite(duration) && duration > 0 ? time / duration : 0);
  const barProgress = Math.max(0, Math.min(1, rawProgress));
  const visClass = visible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none";

  return (
    <div className={`transition-opacity duration-250 ${visClass}`}>
      {/* 顶部渐变压暗 */}
      <div
        className="absolute inset-x-0 top-0 h-20 pointer-events-none z-20"
        style={{ background: "linear-gradient(180deg, rgba(11,11,15,.72) 0%, transparent 100%)" }}
      />
      {/* 顶部左侧：返回/退出全屏 + 剧名与集数 */}
      {(onExitFs || title) && (
        <div
          className="absolute left-4 z-40 flex items-center gap-2 pointer-events-auto"
          style={{
            top: rotated || vpLandscape ? 14 : "calc(var(--sat, 0px) + 8px)",
            right: 148,
          }}
          onPointerDown={(e) => { e.stopPropagation(); onInteract?.(); }}
        >
          {onExitFs && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onInteract?.(); onExitFs(); }}
              aria-label="返回"
              className="hg-chip-strong shrink-0 w-9 h-9 rounded-full backdrop-blur-md flex items-center justify-center pressable"
            >
              <IBack size={18} />
            </button>
          )}
          {(title || episodeLabel) && (
            <div className="min-w-0 overflow-hidden flex items-center gap-1.5 px-3 h-9 rounded-full hg-chip backdrop-blur-md">
              {title && <span className="text-[12.5px] font-semibold hg-ink truncate">{title}</span>}
              {episodeLabel && <span className="shrink-0 text-[11px] hg-ink-3 tabular-nums whitespace-nowrap">· {episodeLabel}</span>}
            </div>
          )}
        </div>
      )}
      {zoomScale > 1.05 && onResetZoom && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onInteract?.(); onResetZoom(); }}
          className="hg-chip-strong absolute left-4 z-40 px-3 h-8 rounded-full backdrop-blur-md text-[11.5px] font-semibold flex items-center gap-1 pressable pointer-events-auto"
          style={{ top: rotated || vpLandscape ? 60 : "calc(var(--sat, 0px) + 54px)" }}
        >
          还原画面 ({zoomScale.toFixed(1)}x)
        </button>
      )}
      {/* 底部渐变压暗 */}
      <div
        className="absolute inset-x-0 bottom-0 h-28 pointer-events-none z-20"
        style={{ background: "linear-gradient(0deg, rgba(11,11,15,.82) 0%, rgba(11,11,15,.35) 55%, transparent 100%)" }}
      />
      <div className="absolute inset-x-0 z-30" style={{ bottom: rotated || vpLandscape ? 48 : "calc(var(--sab, 0px) + 54px)", height: 26, paddingLeft: rotated ? 18 : "max(18px, var(--sal, 0px))", paddingRight: rotated ? 18 : "max(18px, var(--sar, 0px))" }}>
        <div className="relative h-full" style={{ touchAction: "none" }} {...barProps}>
          <div className={`absolute inset-x-0 bottom-[10px] rounded-full transition-all ${barPct !== null ? "h-[5px]" : "h-[3px]"}`}
            style={{ background: "rgba(255,255,255,.28)" }}>
            <div className="h-full rounded-full bg-primary" style={{ width: `${barProgress * 100}%` }} />
          </div>
          {barPct !== null && (
            <div className="absolute left-1/2 -translate-x-1/2 -top-8 px-2.5 py-1 rounded-md hg-chip-strong backdrop-blur-md text-[12px] font-bold tabular-nums whitespace-nowrap">
              {fmtTime(barPct * (duration || 0))} / {fmtTime(duration)}
            </div>
          )}
        </div>
      </div>
      <div
        className="absolute inset-x-0 z-40 flex items-center gap-2"
        style={{ bottom: rotated || vpLandscape ? 10 : "calc(var(--sab, 0px) + 10px)", paddingLeft: rotated ? 18 : "max(18px, var(--sal, 0px))", paddingRight: rotated ? 18 : "max(18px, var(--sar, 0px))" }}
        onPointerDown={(e) => { e.stopPropagation(); onInteract?.(); }}
      >
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onInteract?.(); onTogglePlay(); }}
          aria-label={paused ? "播放" : "暂停"}
          className="hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center backdrop-blur-md pressable">
          {paused ? <IPlayF size={18} className="text-primary ml-0.5" /> : <IPauseF size={17} />}
        </button>
        <span className="shrink-0 text-[11.5px] font-semibold hg-ink-2 tabular-nums">
          {fmtTime(barPct !== null ? barPct * (duration || 0) : time)}
          <span className="hg-ink-4 mx-1">/</span>
          <span className="hg-ink-4">{fmtTime(duration)}</span>
        </span>
        <div className="flex-1" />
        {hasNext && onNext && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onInteract?.(); onNext(); }}
            className="hg-chip shrink-0 flex items-center gap-1 px-2.5 h-8 rounded-full text-[11.5px] font-semibold backdrop-blur-md pressable">
            <INext size={14} />
            <span>下一集</span>
          </button>
        )}
        {hasEpisodes && onOpenEpisodes && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onInteract?.(); onOpenEpisodes(); }}
            className="hg-chip shrink-0 flex items-center gap-1 px-2.5 h-8 rounded-full text-[11.5px] font-semibold backdrop-blur-md pressable">
            <IList size={14} />
            <span>选集</span>
          </button>
        )}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onInteract?.();
            if (speedLock) { setSpeedLock(false); return; }
            const seq = [1, 1.25, 1.5, 2];
            const idx = seq.indexOf(rate);
            setRate(seq[(idx + 1) % seq.length]);
          }}
          className={`shrink-0 flex items-center gap-1 px-2.5 h-8 rounded-full text-[12px] font-bold backdrop-blur-md pressable ${
            effRate !== 1 ? "bg-primary text-on-primary border border-white/20" : "hg-chip hg-ink-2"
          }`}>
          <IBoltF size={12} />{effRate}x
        </button>
      </div>
    </div>
  );
}
