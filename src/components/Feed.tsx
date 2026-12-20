import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { invoke } from "@tauri-apps/api/core";
import { api, cover, fmtTime, hostOf, isMobile, type LineFailoverResult } from "../api";
import { fetchPlayInfo, fetchPostDetail, fetchVideoDetail, getActiveLineKey } from "../queries";
import type { Detail, Episode, Post } from "../types";
import { useStore, type Toast } from "../store";
import { Sheet } from "./ui";
import VideoSurface, { type VideoHandle } from "./VideoSurface";
import PlayerControls from "./PlayerControls";
import { MobileFeedMiniBar, MobileFullscreenControls } from "./MobileProgress";
import PlaybackLock from "./PlaybackLock";
import CinemaDetailShelf, { DesktopCinemaDock } from "./CinemaDetailShelf";
import { playbackProgressStore } from "../playbackStore";
import { INITIAL_MACHINE_STATE, playerStateReducer } from "../playerStateMachine";
import { ArticlePanel, CommentsPanel, EpisodesPanel } from "./Panels";
import LinePicker from "./LinePicker";
import { hasOpenOverlay, pushBackHandler } from "../back";
import { IClock, IRefresh } from "../icons";
import { useMediaSession } from "../hooks/useMediaSession";
import { getPlaybackCapabilities } from "../player/types";
import { enterMedia3Pip, useMedia3Pip } from "../player/Media3Backend";
import {
  IBack, IBoltF, ICompress, IExpand, IList, ILockF, IPip, IPlayF, IStar, IStarF, IVol, IVolMute,
} from "../icons";

type Props = {
  videoIds: number[];
  startIndex?: number;
  title?: string;
  mode: "home" | "context";
  kind?: "video" | "post";
  active: boolean;
  bottomInset: number;
  onBack?: () => void;
  onNearEnd?: () => void;
  startEp?: number;
  startTime?: number;
};

function pruneRecord<T>(record: Record<string | number, T>, keepKey: string | number, max = 20): Record<string | number, T> {
  const keys = Object.keys(record);
  if (keys.length <= max) return record;
  const keepStr = String(keepKey);
  const next: Record<string | number, T> = {};
  const older = keys.filter((k) => k !== keepStr);
  const retain = new Set([keepStr, ...older.slice(older.length - (max - 1))]);
  for (const k of keys) {
    if (retain.has(k)) next[k] = record[k];
  }
  return next;
}

/** 执行播放器「换线重试」：调用后端阶梯熔断选线，按 `session_cleared` 精确处理登录态与缓存 */
export async function performFeedLineFailover(opts: {
  syncActiveLine: (base: string, cfg?: { sessionCleared?: boolean; clearCaches?: boolean }) => void;
  toast: (msg: string, icon?: Toast["icon"]) => void;
  onSwitched: (res: LineFailoverResult) => void;
}): Promise<LineFailoverResult | null> {
  const res = await api.lineFailover(undefined, "playback_error");
  if (!res?.next) {
    opts.toast("暂无其他可用备用线路", "info");
    return null;
  }
  opts.syncActiveLine(res.next, {
    sessionCleared: !!res.session_cleared,
    clearCaches: true,
  });
  opts.onSwitched(res);
  if (res.session_cleared) {
    opts.toast(`已切换至备用线路：${hostOf(res.next)}（跨站已退出登录）`, "ok");
  } else if (res.fallback_mode) {
    opts.toast(`线路冷却中，已启用兜底线路：${hostOf(res.next)}`, "info");
  } else {
    opts.toast(`已切换至备用线路：${hostOf(res.next)}`, "ok");
  }
  return res;
}

function CinemaErrorOverlay({
  err,
  switchingLine,
  canFailover,
  onRetry,
  onFailover,
}: {
  err: string;
  switchingLine: boolean;
  canFailover: boolean;
  onRetry: () => void;
  onFailover: () => void;
}) {
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center p-4">
      <div
        className="rounded-2xl p-4 flex flex-col items-center gap-2.5 text-[12.5px] hg-ink-2 border border-white/10 backdrop-blur-xl elev-3"
        style={{ background: "var(--p-s1-90)" }}
      >
        <span className="font-semibold text-white">视频暂时无法加载</span>
        <span className="text-[10.5px] hg-ink-4 max-w-[240px] text-center break-all">{err}</span>
        <div className="flex items-center gap-2 mt-0.5">
          <button
            className="px-4 py-1.5 rounded-full hg-chip-strong text-[12px] font-semibold pressable"
            onClick={onRetry}
          >
            重新加载
          </button>
          {canFailover && (
            <button
              className="px-3.5 py-1.5 rounded-full brand-grad text-[12px] font-semibold pressable disabled:opacity-60"
              disabled={switchingLine}
              onClick={onFailover}
            >
              {switchingLine ? "切线中…" : "换线重试"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 标准影院播放器详情页（顶部影院舞台 + 下方选集与详情；桌面端为宽屏剧院 + 右侧选集栏） */
export default function Feed({
  videoIds,
  startIndex = 0,
  title = "",
  mode,
  kind = "video",
  active,
  onBack,
  onNearEnd,
  startEp,
  startTime,
}: Props) {
  const {
    follows, isFav, toggleFavLocal, toggleFollowLocal, muted, setMuted, volume, setVolume, toast,
    addHistory, getProgress, user, syncActiveLine, lineBase, activeSpaceId, sourceEpoch, setLoginOpen, autoNext, screenDim,
    sleepTimerMinutes, sleepTimerDeadline, setSleepTimer, theater, setTheater, fs, setFs,
    clean, setClean, controlsLocked, setControlsLocked, playbackRate, setPlaybackRate,
    skipRules, setSkipRule, restPoolAvailable,
  } = useStore(
    useShallow((s) => ({
      follows: s.follows,
      isFav: s.isFav,
      toggleFavLocal: s.toggleFavLocal,
      toggleFollowLocal: s.toggleFollowLocal,
      muted: s.muted,
      setMuted: s.setMuted,
      volume: s.volume,
      setVolume: s.setVolume,
      toast: s.toast,
      addHistory: s.addHistory,
      getProgress: s.getProgress,
      user: s.user,
      syncActiveLine: s.syncActiveLine,
      lineBase: s.lineBase,
      activeSpaceId: s.activeSpaceId,
      sourceEpoch: s.sourceEpoch,
      setLoginOpen: s.setLoginOpen,
      autoNext: s.autoNext,
      screenDim: s.screenDim,
      sleepTimerMinutes: s.sleepTimerMinutes,
      sleepTimerDeadline: s.sleepTimerDeadline,
      setSleepTimer: s.setSleepTimer,
      theater: s.theater,
      setTheater: s.setTheater,
      fs: s.fs,
      setFs: s.setFs,
      clean: s.clean,
      setClean: s.setClean,
      controlsLocked: s.controlsLocked,
      setControlsLocked: s.setControlsLocked,
      playbackRate: s.playbackRate,
      setPlaybackRate: s.setPlaybackRate,
      skipRules: s.skipRules,
      setSkipRule: s.setSkipRule,
      restPoolAvailable: s.restPoolAvailable,
    })),
  );
  const isDesktop = !isMobile;
  const capabilities = getPlaybackCapabilities();
  const media3Pip = useMedia3Pip();

  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<VideoHandle>(null);
  const initId = videoIds[startIndex];
  const hasExplicitInit = startEp !== undefined || startTime !== undefined;
  const [initialRestore] = useState(() => {
    if (!initId || kind !== "video" || hasExplicitInit) return null;
    return getProgress(initId) ?? null;
  });
  const [index, setIndex] = useState(startIndex);
  const [epMap, setEpMap] = useState<Record<number, number>>(() => {
    if (!initId) return {};
    if (startEp) return { [initId]: startEp };
    if (initialRestore && initialRestore.ep > 1) return { [initId]: initialRestore.ep };
    return {};
  });
  const [details, setDetails] = useState<Record<string, Detail>>({});
  const [playUrls, setPlayUrls] = useState<Record<string, string>>({});
  const [posts, setPosts] = useState<Record<string, Post>>({});

  const timeRef = useRef(0);
  const [duration, setDuration] = useState(0);
  const [vsize, setVsize] = useState({ w: 0, h: 0 });
  const [machine, dispatchMachine] = useReducer(playerStateReducer, INITIAL_MACHINE_STATE);
  const paused = machine.status === "paused";
  const waiting = machine.status === "loading" || machine.status === "buffering";
  const err = machine.status === "error" ? (machine.error || "播放异常") : "";

  /* 桌面右侧停靠面板默认打开，移动端全屏抽屉默认关闭 */
  const [panel, setPanel] = useState<"episodes" | "comments" | "article" | "detail" | "sleep" | null>(null);
  const [linePickerOpen, setLinePickerOpen] = useState(false);
  const [dockTab, setDockTab] = useState<"episodes" | "detail" | "comments">("episodes");
  const [dockOpen, setDockOpen] = useState(true);
  const [playTry, setPlayTry] = useState(0);

  useEffect(() => {
    if (!active) setControlsLocked(false);
  }, [active, setControlsLocked]);

  useEffect(() => {
    if (isDesktop) return undefined;
    const w = window as unknown as { __GUOPLAY_ANDROID__?: { setGestureExclusion?: (enabled: boolean) => void } };
    w.__GUOPLAY_ANDROID__?.setGestureExclusion?.(Boolean(active && fs));
    return () => {
      w.__GUOPLAY_ANDROID__?.setGestureExclusion?.(false);
    };
  }, [active, fs, isDesktop]);
  useEffect(() => () => {
    setControlsLocked(false);
  }, [setControlsLocked]);

  const [, setTimerTick] = useState(0);
  useEffect(() => {
    if (sleepTimerDeadline === null || !active) return undefined;
    const expire = () => {
      videoRef.current?.pause();
      setSleepTimer(null);
      toast("睡眠定时已生效，已暂停播放", "info");
    };
    const remaining = sleepTimerDeadline - Date.now();
    if (remaining <= 0) {
      expire();
      return undefined;
    }
    const deadlineTimer = window.setTimeout(expire, remaining);
    const pollId = window.setInterval(() => {
      if (Date.now() >= sleepTimerDeadline) expire();
      else setTimerTick((t) => t + 1);
    }, 15000);
    return () => {
      window.clearTimeout(deadlineTimer);
      window.clearInterval(pollId);
    };
  }, [sleepTimerDeadline, active, setSleepTimer, toast]);

  const [switchingLine, setSwitchingLine] = useState(false);
  const handleFailoverLine = useCallback(async () => {
    if (switchingLine) return;
    setSwitchingLine(true);
    try {
      await performFeedLineFailover({
        syncActiveLine,
        toast,
        onSwitched: () => {
          setPlayUrls({});
          dispatchMachine({ type: "RETRY" });
          setPlayTry((n) => n + 1);
        },
      });
    } catch (e) {
      toast((e as Error).message || "切换线路失败", "info");
    } finally {
      setSwitchingLine(false);
    }
  }, [switchingLine, syncActiveLine, toast]);

  const rate = playbackRate;
  const setRate = setPlaybackRate;
  const resumeRef = useRef<{ key: string; t: number } | null>(
    startTime && startTime > 1
      ? { key: `${initId}:${startEp || 1}`, t: startTime }
      : initialRestore && initialRestore.t > 1 && (!initialRestore.dur || initialRestore.t < initialRestore.dur - 3)
        ? { key: `${initId}:${initialRestore.ep}`, t: initialRestore.t }
        : null,
  );
  const liveRef = useRef({ id: 0, ep: 1, dur: 0, t: 0 });
  const lastSaveRef = useRef(0);

  const [vpLandscape, setVpLandscape] = useState(
    () => typeof window !== "undefined" && window.innerWidth > window.innerHeight,
  );
  const vpLandscapeRef = useRef(vpLandscape);

  const [idle, setIdle] = useState(false);
  const idleTimer = useRef<number | undefined>(undefined);
  const wake = useCallback(() => {
    setIdle(false);
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), 2800);
  }, []);
  useEffect(() => {
    if (!isDesktop) return undefined;
    wake();
    return () => window.clearTimeout(idleTimer.current);
  }, [isDesktop, wake]);
  useEffect(() => {
    if (paused) { setIdle(false); window.clearTimeout(idleTimer.current); }
  }, [paused]);

  const [fullscreen, setFullscreen] = useState(false);
  const [holdSpeed, setHoldSpeed] = useState(false);
  const [speedLock, setSpeedLock] = useState(false);
  const [lockArmed, setLockArmed] = useState(false);
  const holdRef = useRef(false);
  const lockArmedRef = useRef(false);
  const [scrub, setScrub] = useState<{ pct: number; target: number } | null>(null);
  const scrubTarget = useRef<number | null>(null);
  const scrubRafRef = useRef<number | null>(null);
  const pendingScrubRef = useRef<{ pct: number; target: number } | null>(null);
  const zoomRafRef = useRef<number | null>(null);
  const pendingZoomRef = useRef<{ scale: number; x: number; y: number; gesturing: boolean } | null>(null);
  const feedRootRef = useRef<HTMLDivElement>(null);
  const [portraitFit, setPortraitFit] = useState<"contain" | "cover">(() => {
    try {
      return (localStorage.getItem("guoplay_fit") as "contain" | "cover") || "contain";
    } catch {
      return "contain";
    }
  });
  const updatePortraitFit = useCallback((fit: "contain" | "cover" | ((f: "contain" | "cover") => "contain" | "cover")) => {
    setPortraitFit((curr) => {
      const next = typeof fit === "function" ? fit(curr) : fit;
      try { localStorage.setItem("guoplay_fit", next); } catch { /* ignore */ }
      return next;
    });
  }, []);
  const [zoom, setZoom] = useState({ scale: 1, x: 0, y: 0, gesturing: false });
  const pinchRef = useRef<{
    dist0: number; midX0: number; midY0: number; scale0: number; x0: number; y0: number;
  } | null>(null);
  const gesture = useRef<{
    x: number; y: number; startX: number; startY: number; t: number; timer: number | null;
    mode: "idle" | "hold" | "scrub" | "pan"; base: number; width: number; playing: boolean;
  } | null>(null);

  const rawLineKey = lineBase || getActiveLineKey();
  const lineScope = `${activeSpaceId}|${sourceEpoch}|${rawLineKey}`;
  const prevLineScopeRef = useRef(lineScope);
  const curId = videoIds[index];
  const detailKey = curId ? `${lineScope}|${curId}` : "";
  const detail = detailKey ? details[detailKey] : undefined;
  const curEp = epMap[curId] || 1;
  const epKey = `${curId}:${curEp}`;
  const playKey = `${lineScope}|${epKey}`;
  const playUrl = playUrls[playKey] || "";
  useEffect(() => {
    videoRef.current?.trace("page.active", { active, view: mode, video_id: curId, episode: curEp });
  }, [active, mode, curId, curEp]);
  const episodes = detail?.episodes || [];
  const postKey = curId ? `${lineScope}|${curId}` : "";
  const post = postKey ? posts[postKey] : undefined;
  const skipRule = curId ? skipRules[curId] : undefined;
  const introSkippedKeyRef = useRef<string | null>(null);
  const outroTriggeredKeyRef = useRef<string | null>(null);
  const prewarmedKeysRef = useRef(new Set<string>());
  const restoredIdsRef = useRef(
    new Set<number>(initId && (hasExplicitInit || kind === "video") ? [initId] : []),
  );

  const persistLiveProgress = useCallback(() => {
    const s = liveRef.current;
    if (s.id && s.dur > 0) addHistory(s.id, s.ep, s.t, s.dur);
  }, [addHistory]);

  useEffect(() => {
    if (!curId || kind !== "video" || restoredIdsRef.current.has(curId)) return;
    restoredIdsRef.current.add(curId);
    if (epMap[curId] !== undefined) return;
    const saved = getProgress(curId);
    if (!saved) return;
    if (saved.ep > 1) {
      setEpMap((m) => (m[curId] === undefined ? { ...m, [curId]: saved.ep } : m));
    }
    if (saved.t > 1 && (!saved.dur || saved.t < saved.dur - 3)) {
      resumeRef.current = { key: `${curId}:${saved.ep}`, t: saved.t };
    }
  }, [curId, kind, epMap, getProgress]);

  const syncPositionRef = useRef<(t: number, d?: number) => void>(() => {});
  const onEndedRef = useRef<(fromOutro?: boolean) => void>(() => {});

  const onTimeTick = (t: number) => {
    timeRef.current = t;
    liveRef.current = { id: curId, ep: curEp, dur: duration, t };
    if (gesture.current?.mode !== "scrub") {
      playbackProgressStore.setTime(t);
    }
    syncPositionRef.current(t, duration);
    if (
      skipRule?.tail &&
      skipRule.tail > 0 &&
      duration > skipRule.tail + 5 &&
      t >= duration - skipRule.tail &&
      outroTriggeredKeyRef.current !== playKey
    ) {
      outroTriggeredKeyRef.current = playKey;
      onEndedRef.current(true);
      return;
    }
    const now = Date.now();
    if (duration > 0 && now - lastSaveRef.current > 5000) {
      lastSaveRef.current = now;
      addHistory(curId, curEp, t, duration);
    }
  };

  const onDurationTick = (d: number) => {
    setDuration(d);
    playbackProgressStore.setDuration(d);
    liveRef.current = { ...liveRef.current, dur: d };
    const r = resumeRef.current;
    if (r && r.key === epKey && r.t > 1 && (!d || r.t < d - 3)) {
      resumeRef.current = null;
      introSkippedKeyRef.current = playKey;
      videoRef.current?.seek(r.t, "history_resume");
      timeRef.current = r.t;
      playbackProgressStore.setTime(r.t);
      return;
    }
    if (
      introSkippedKeyRef.current !== playKey &&
      skipRule?.head &&
      skipRule.head > 0 &&
      d > skipRule.head + 5
    ) {
      introSkippedKeyRef.current = playKey;
      videoRef.current?.seek(skipRule.head, "skip_intro");
      timeRef.current = skipRule.head;
      playbackProgressStore.setTime(skipRule.head);
      toast(`已跳过片头 ${skipRule.head}s`, "info");
    }
  };

  const meta = kind === "post"
    ? {
        title: post?.title || "",
        cover: post?.cover || "",
        desc: post?.content || post?.desc || "",
        author: "果果社区",
        authorId: -1,
        score: 0,
        hot: post?.hot || 0,
        total: 1,
        comment: 0,
        episodes: [] as Episode[],
      }
    : {
        title: detail?.title || "",
        cover: detail?.cover || "",
        desc: detail?.description || "",
        author: detail?.author?.name || "本地片源",
        authorId: detail?.author?.id || -1,
        score: detail?.score || 0,
        hot: detail?.counts?.hot || 0,
        total: detail?.episodes?.length || detail?.episode_count || 0,
        comment: detail?.counts?.comment ?? 0,
        episodes: detail?.episodes || [],
      };

  const posterUrl = cover(meta.cover, 900);
  const hasVideo = kind === "video" || !!post?.video_url;
  const articleHtml = kind === "post" && !hasVideo ? (post?.content || "") : "";

  const cycleRate = () => {
    if (speedLock) {
      setSpeedLock(false);
      toast("已解除倍速锁定", "info");
      return;
    }
    const seq = [1, 1.25, 1.5, 2];
    const next = seq[(seq.indexOf(rate) + 1) % seq.length];
    setRate(next);
    videoRef.current?.rate(next);
    toast(`倍速: ${next}x`, "info");
  };

  const effRate = holdSpeed || speedLock ? 2 : rate;
  const isLandscapeVideo = vsize.w > vsize.h && vsize.h > 0;
  const rotated = !isDesktop && fs && isLandscapeVideo && !vpLandscape;

  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const keepPlayingTimers = useRef<number[]>([]);
  const keepPlayingThroughTransition = useCallback(() => {
    keepPlayingTimers.current.forEach((id) => window.clearTimeout(id));
    keepPlayingTimers.current = [];
    const engine = videoRef.current;
    const shouldPlay = engine?.isPaused ? !engine.isPaused() : (engine?.el() ? !engine.el()!.paused : !pausedRef.current);
    if (!shouldPlay) return;
    for (const delay of [50, 160, 360]) {
      const tid = window.setTimeout(() => {
        if (pausedRef.current) return;
        const eng = videoRef.current;
        if (!eng) return;
        const v = eng.el();
        if (v) {
          if (v.paused && !v.ended) eng.play();
        } else if (eng.isPaused?.()) {
          eng.play();
        }
      }, delay);
      keepPlayingTimers.current.push(tid);
    }
  }, []);

  useEffect(() => () => {
    keepPlayingTimers.current.forEach((id) => window.clearTimeout(id));
  }, []);

  useEffect(() => {
    if (isDesktop) return undefined;
    const onViewportChange = () => {
      const isLand = window.innerWidth > window.innerHeight;
      if (vpLandscapeRef.current !== isLand) {
        vpLandscapeRef.current = isLand;
        setVpLandscape(isLand);
        if (active) {
          setFs(isLand);
          keepPlayingThroughTransition();
        }
      }
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("orientationchange", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("orientationchange", onViewportChange);
    };
  }, [isDesktop, active, setFs, keepPlayingThroughTransition]);

  const enterFs = useCallback(() => {
    keepPlayingThroughTransition();
    setClean(false);
    setFs(true);
    if (isLandscapeVideo) {
      invoke("set_orientation", { landscape: true }).catch(() => {});
      try {
        (screen.orientation as unknown as { lock?: (o: string) => Promise<void> })?.lock?.("landscape")?.catch(() => {});
      } catch { /* ignore */ }
    }
  }, [isLandscapeVideo, setClean, setFs, keepPlayingThroughTransition]);

  const exitFs = useCallback(() => {
    keepPlayingThroughTransition();
    setClean(false);
    setFs(false);
    invoke("set_orientation", { landscape: false }).catch(() => {});
    try { screen.orientation?.unlock?.(); } catch { /* ignore */ }
  }, [setClean, setFs, keepPlayingThroughTransition]);

  useEffect(() => {
    if (!isDesktop && fs && isLandscapeVideo) {
      invoke("set_orientation", { landscape: true }).catch(() => {});
    }
  }, [isDesktop, fs, isLandscapeVideo]);

  const go = useCallback((delta: number) => {
    const next = Math.max(0, Math.min(videoIds.length - 1, index + delta));
    setIndex(next);
    if (onNearEnd && next >= videoIds.length - 2) onNearEnd();
  }, [index, videoIds.length, onNearEnd]);

  useEffect(() => {
    if (prevLineScopeRef.current === lineScope) return;
    prevLineScopeRef.current = lineScope;
    prewarmedKeysRef.current.clear();
    setPlayUrls({});
    setDetails({});
    setPosts({});
  }, [lineScope]);

  useEffect(() => {
    if (kind !== "video") return undefined;
    let alive = true;
    const need = [videoIds[index], videoIds[index + 1]].filter(Boolean);
    need.forEach((id) => {
      const k = `${lineScope}|${id}`;
      if (details[k]) return;
      fetchVideoDetail(id, rawLineKey)
        .then((d) => { if (alive) setDetails((m) => pruneRecord({ ...m, [k]: d }, detailKey, 20)); })
        .catch(() => {});
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, index, videoIds, lineScope]);

  useEffect(() => {
    if (kind !== "post" || !curId || posts[postKey]) return undefined;
    let alive = true;
    fetchPostDetail(curId, rawLineKey)
      .then((p) => { if (alive) setPosts((m) => pruneRecord({ ...m, [postKey]: p }, postKey, 20)); })
      .catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, curId, lineScope]);

  useEffect(() => {
    if (kind !== "video" || !curId || playUrls[playKey]) return undefined;
    // 切换至尚未恢复进度的多集剧集时，等待恢复 effect 先更新 epMap，避免以默认第 1 集覆盖历史 ep/t。
    if (
      kind === "video" &&
      epMap[curId] === undefined &&
      !restoredIdsRef.current.has(curId) &&
      (getProgress(curId)?.ep ?? 1) > 1
    ) {
      return undefined;
    }
    let alive = true;
    fetchPlayInfo(curId, curEp, rawLineKey)
      .then((info) => {
        if (!alive) return;
        if (!info?.video_url) throw new Error("暂无播放地址");
        setPlayUrls((m) => pruneRecord({ ...m, [playKey]: info.video_url }, playKey, 20));
        addHistory(curId, curEp);
      })
      .catch((e) => { if (alive) dispatchMachine({ type: "ERROR", error: (e as Error).message || "取播放地址失败" }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curId, curEp, lineScope, playTry]);

  useEffect(() => {
    timeRef.current = 0;
    playbackProgressStore.reset();
    setDuration(0);
    dispatchMachine({ type: "LOAD_START" });
    setVsize({ w: 0, h: 0 });
    setZoom({ scale: 1, x: 0, y: 0, gesturing: false });
    return () => {
      persistLiveProgress();
    };
  }, [playKey, persistLiveProgress]);

  useEffect(() => {
    if (!active || kind !== "video" || machine.status !== "playing" || !curId) return undefined;
    const nextEp = episodes.find((e) => e.ep_num === curEp + 1);
    if (!nextEp) return undefined;
    const key = `${lineScope}|${curId}:${nextEp.ep_num}`;
    if (prewarmedKeysRef.current.has(key)) return undefined;
    const tid = window.setTimeout(() => {
      if (prewarmedKeysRef.current.has(key)) return;
      if (prewarmedKeysRef.current.size >= 120) prewarmedKeysRef.current.clear();
      prewarmedKeysRef.current.add(key);
      void api.prewarmEpisode(curId, nextEp.ep_num);
    }, 1500);
    return () => window.clearTimeout(tid);
  }, [active, kind, machine.status, curId, curEp, episodes, lineScope]);

  useEffect(() => {
    setZoom({ scale: 1, x: 0, y: 0, gesturing: false });
  }, [fs]);

  useEffect(() => { videoRef.current?.mute(muted); }, [muted]);
  useEffect(() => { videoRef.current?.volume(volume); }, [volume]);
  useEffect(() => { videoRef.current?.rate(effRate); }, [effRate, playKey]);

  useEffect(() => () => {
    const s = liveRef.current;
    if (s.id && s.dur) addHistory(s.id, s.ep, s.t, s.dur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleMuteSync = () => {
    const next = !muted;
    videoRef.current?.mute(next);
    setMuted(next);
  };

  const toggleFull = () => {
    const el = stageRef.current;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen().catch(() => {});
  };

  useEffect(() => {
    const onFs = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const togglePip = async () => {
    if (capabilities.backend === "android-media3") {
      const ok = videoRef.current?.enterPip?.() ?? enterMedia3Pip();
      if (!ok) toast("当前设备或系统版本不支持画中画", "info");
      return;
    }
    try {
      const v = videoRef.current?.el();
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (v && document.pictureInPictureEnabled) await v.requestPictureInPicture();
      else toast("当前环境不支持画中画", "info");
    } catch { toast("画中画开启失败", "info"); }
  };

  const requireLogin = () => { if (!user) { setLoginOpen(true); return false; } return true; };

  const onFav = () => {
    if (!curId) return;
    if (restPoolAvailable && !requireLogin()) return;
    const on = toggleFavLocal(curId);
    toast(on ? "已收藏" : "已取消收藏", on ? "star" : "info");
    if (restPoolAvailable) {
      if (kind === "post") api.postCollect(curId, on).catch(() => {});
      else api.collect(curId, on).catch(() => {});
    }
  };

  const onFollow = () => {
    const uid = meta.authorId > 0 ? meta.authorId : undefined;
    if (!uid) return;
    if (restPoolAvailable && !requireLogin()) return;
    const on = toggleFollowLocal(uid);
    const authorName = detail?.author?.name || meta.author || "作者";
    toast(on ? `已关注 ${authorName}` : "已取消关注", on ? "ok" : "info");
    if (restPoolAvailable) api.follow(uid, on).catch(() => {});
  };

  const pickEp = useCallback((ep: number) => {
    if (!curId) return;
    setEpMap((m) => ({ ...m, [curId]: ep }));
    setPanel(null);
  }, [curId]);

  const handleNextEpisodeOrVideo = useCallback(() => {
    const nx = episodes.find((e) => e.ep_num === curEp + 1);
    if (nx) pickEp(nx.ep_num);
    else if (index < videoIds.length - 1) go(1);
  }, [episodes, curEp, pickEp, index, videoIds.length, go]);

  const handlePrevEpisodeOrVideo = useCallback(() => {
    const prev = episodes.find((e) => e.ep_num === curEp - 1);
    if (prev) pickEp(prev.ep_num);
    else if (index > 0) go(-1);
  }, [episodes, curEp, pickEp, index, go]);

  const handlePlaybackEnded = useCallback((fromOutro = false) => {
    if (sleepTimerMinutes === -1) {
      videoRef.current?.pause();
      setSleepTimer(null);
      toast("睡眠定时：本集已播完，已暂停播放", "info");
      return;
    }
    if (fromOutro && !autoNext) {
      if (duration > 0) {
        const endTarget = Math.max(0, duration - 0.15);
        timeRef.current = endTarget;
        playbackProgressStore.setTime(endTarget);
        videoRef.current?.seek(endTarget, false);
      }
      videoRef.current?.pause();
      toast("已跳过片尾，已暂停播放", "info");
      return;
    }
    if (autoNext) {
      const next = episodes.find((e) => e.ep_num === curEp + 1);
      if (next) {
        if (fromOutro) toast("已跳过片尾，自动播放下一集", "info");
        pickEp(next.ep_num);
      } else if (index < videoIds.length - 1) {
        go(1);
        toast("当前剧集已完结，为您播放下一部", "info");
      } else {
        if (fromOutro) {
          if (duration > 0) {
            const endTarget = Math.max(0, duration - 0.15);
            timeRef.current = endTarget;
            playbackProgressStore.setTime(endTarget);
            videoRef.current?.seek(endTarget, false);
          }
          videoRef.current?.pause();
        }
        toast("全剧已播完", "info");
      }
    }
  }, [sleepTimerMinutes, setSleepTimer, toast, autoNext, duration, episodes, curEp, pickEp, index, videoIds.length, go]);

  onEndedRef.current = handlePlaybackEnded;

  const onToggleSkipHead = useCallback(() => {
    if (!curId) return;
    if (skipRule?.head) {
      setSkipRule(curId, { head: undefined });
      toast("已清除片头跳过", "info");
    } else {
      const sec = timeRef.current >= 2 ? Math.round(timeRef.current) : 10;
      setSkipRule(curId, { head: sec });
      toast(`已设置跳过片头前 ${sec} 秒`, "ok");
    }
  }, [curId, skipRule?.head, setSkipRule, toast]);

  const onToggleSkipTail = useCallback(() => {
    if (!curId) return;
    if (skipRule?.tail) {
      setSkipRule(curId, { tail: undefined });
      toast("已清除片尾跳过", "info");
    } else {
      const remain = duration > 0 ? Math.round(duration - timeRef.current) : 0;
      const sec = remain >= 2 && remain <= 120 ? remain : 10;
      setSkipRule(curId, { tail: sec });
      toast(`已设置跳过片尾最后 ${sec} 秒`, "ok");
    }
  }, [curId, skipRule?.tail, duration, setSkipRule, toast]);

  /* 移动端控制条自动隐匿（非全屏点按舞台切显隐，播放中 3.2s 自动收起） */
  const [hudVisible, setHudVisible] = useState(true);
  const hudHideTimerRef = useRef<number | null>(null);
  const clearHudTimer = useCallback(() => {
    if (hudHideTimerRef.current !== null) {
      window.clearTimeout(hudHideTimerRef.current);
      hudHideTimerRef.current = null;
    }
  }, []);
  const revealHud = useCallback(() => {
    setHudVisible(true);
    clearHudTimer();
    if (!isDesktop && !paused && !controlsLocked && !panel) {
      hudHideTimerRef.current = window.setTimeout(() => {
        setHudVisible(false);
        hudHideTimerRef.current = null;
      }, 3200);
    }
  }, [clearHudTimer, isDesktop, paused, controlsLocked, panel]);

  useEffect(() => {
    if (isDesktop) {
      clearHudTimer();
      return undefined;
    }
    if (paused || controlsLocked || panel) {
      clearHudTimer();
      setHudVisible(true);
      return undefined;
    }
    revealHud();
    return clearHudTimer;
  }, [isDesktop, paused, controlsLocked, panel, fs, revealHud, clearHudTimer]);

  /* 键盘快捷键 */
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Escape") return;
    if (panel || hasOpenOverlay() || useStore.getState().loginOpen) return;
    switch (e.key) {
      case " ": e.preventDefault(); videoRef.current?.toggle(); break;
      case "ArrowLeft": e.preventDefault(); videoRef.current?.seek(Math.max(0, timeRef.current - 5), "keyboard_shortcut"); break;
      case "ArrowRight": e.preventDefault(); videoRef.current?.seek(timeRef.current + 5, "keyboard_shortcut"); break;
      case "f": case "F": if (isDesktop) toggleFull(); else if (fs) exitFs(); else enterFs(); break;
      case "t": case "T": setTheater((v) => !v); break;
      case "m": case "M": toggleMuteSync(); break;
      case "s": case "S": onFav(); break;
      case "c": case "C":
        if (restPoolAvailable) {
          if (isDesktop) { setDockOpen(true); setDockTab("comments"); }
          else setPanel("comments");
        }
        break;
      case "e": case "E":
        if (isDesktop) {
          setDockOpen(true);
          setDockTab("episodes");
        } else if (fs) {
          setPanel("episodes");
        } else {
          feedRootRef.current?.querySelector(`[data-ep-btn="${curEp}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
        }
        break;
      default: break;
    }
  };
  useEffect(() => {
    if (!active || controlsLocked) return;
    const fn = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [active, controlsLocked]);

  useEffect(() => {
    if (!active) return undefined;
    const handleBack = () => {
      if (panel) { setPanel(null); return true; }
      if (clean) { setClean(false); return true; }
      if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return true; }
      if (fs) { exitFs(); return true; }
      if (mode === "context" && onBack) { onBack(); return true; }
      return false;
    };
    return pushBackHandler(handleBack);
  }, [active, panel, clean, fs, exitFs, mode, onBack]);

  /* 手势识别：缩放 + 长按 2x + 横向拖动进度 */
  const cancelSingleGesture = () => {
    if (scrubRafRef.current !== null) { cancelAnimationFrame(scrubRafRef.current); scrubRafRef.current = null; }
    pendingScrubRef.current = null;
    const g = gesture.current;
    if (g?.timer) window.clearTimeout(g.timer);
    gesture.current = null;
    if (holdRef.current) { holdRef.current = false; setHoldSpeed(false); }
    lockArmedRef.current = false;
    setLockArmed(false);
    setScrub(null);
    scrubTarget.current = null;
  };

  const onTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isDesktop || controlsLocked) return;
    if (e.touches.length === 2) {
      cancelSingleGesture();
      const [t0, t1] = [e.touches[0], e.touches[1]];
      pinchRef.current = {
        dist0: Math.max(12, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)),
        midX0: (t0.clientX + t1.clientX) / 2,
        midY0: (t0.clientY + t1.clientY) / 2,
        scale0: zoom.scale,
        x0: zoom.x,
        y0: zoom.y,
      };
    }
  };

  const onTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isDesktop || controlsLocked) return;
    if (e.touches.length === 2 && pinchRef.current) {
      const p = pinchRef.current;
      const [t0, t1] = [e.touches[0], e.touches[1]];
      const dist = Math.max(12, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      const nextScale = Math.max(0.85, Math.min(3.5, p.scale0 * (dist / p.dist0)));
      const rawDx = midX - p.midX0;
      const rawDy = midY - p.midY0;
      const dx = rotated ? rawDy : rawDx;
      const dy = rotated ? -rawDx : rawDy;
      const maxX = Math.max(0, (nextScale - 1) * window.innerWidth * 0.55);
      const maxY = Math.max(0, (nextScale - 1) * window.innerHeight * 0.55);
      pendingZoomRef.current = {
        scale: nextScale,
        x: Math.max(-maxX, Math.min(maxX, p.x0 + dx)),
        y: Math.max(-maxY, Math.min(maxY, p.y0 + dy)),
        gesturing: true,
      };
      if (zoomRafRef.current === null) {
        zoomRafRef.current = requestAnimationFrame(() => {
          zoomRafRef.current = null;
          if (pendingZoomRef.current) setZoom(pendingZoomRef.current);
        });
      }
    }
  };

  const onTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isDesktop) return;
    const isCancel = e.type === "touchcancel";
    if (pinchRef.current && (isCancel || e.touches.length < 2)) {
      pinchRef.current = null;
      setZoom((prev) => (prev.scale < 1.08 ? { scale: 1, x: 0, y: 0, gesturing: false } : { ...prev, gesturing: false }));
    }
  };

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDesktop || controlsLocked || !active || !e.isPrimary || pinchRef.current || gesture.current || e.button !== 0) return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 0;
    if (vw > 0 && (e.clientX <= 18 || e.clientX >= vw - 18)) return;
    const el = e.currentTarget;
    const span = rotated ? (el.clientHeight || window.innerHeight || 1) : (el.clientWidth || 1);
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    gesture.current = {
      x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY,
      t: Date.now(), base: timeRef.current, width: span,
      playing: videoRef.current?.isPaused ? !videoRef.current.isPaused() : videoRef.current?.el()?.paused === false,
      mode: "idle",
      timer: window.setTimeout(() => {
        const cur = gesture.current;
        if (!cur || cur.mode !== "idle" || pinchRef.current) return;
        cur.mode = "hold";
        holdRef.current = true;
        setHoldSpeed(true);
        setLockArmed(false);
        lockArmedRef.current = false;
        try { navigator.vibrate?.(25); } catch { /* ignore */ }
      }, 380) as unknown as number,
    };
  };

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pinchRef.current) { cancelSingleGesture(); return; }
    const g = gesture.current;
    if (!g || isDesktop || !e.isPrimary) return;
    const rawDx = e.clientX - g.x;
    const rawDy = e.clientY - g.y;
    const dx = rotated ? rawDy : rawDx;
    const dy = rotated ? -rawDx : rawDy;

    if (g.mode === "hold") {
      const upDist = rotated ? (e.clientX - g.startX) : (g.startY - e.clientY);
      const armed = upDist > 64;
      if (armed !== lockArmedRef.current) {
        lockArmedRef.current = armed;
        setLockArmed(armed);
      }
      return;
    }

    if (g.mode === "idle") {
      if (Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        if (g.timer) window.clearTimeout(g.timer);
        g.mode = "scrub";
      } else if (Math.abs(dy) > 16) {
        if (g.timer) window.clearTimeout(g.timer);
        g.mode = "pan";
      }
      return;
    }

    if (g.mode === "scrub") {
      const total = duration || 0;
      if (!total) return;
      const spanSec = Math.min(total, 180);
      const target = Math.max(0, Math.min(total - 0.2, g.base + (dx / g.width) * spanSec));
      scrubTarget.current = target;
      pendingScrubRef.current = { pct: (target / total) * 100, target };
      if (scrubRafRef.current === null) {
        scrubRafRef.current = requestAnimationFrame(() => {
          scrubRafRef.current = null;
          if (pendingScrubRef.current) setScrub(pendingScrubRef.current);
        });
      }
    }
  };

  const onUp = (e?: React.PointerEvent<HTMLDivElement>, cancelled = false) => {
    if (pinchRef.current) return;
    if (e && !e.isPrimary) return;
    if (scrubRafRef.current !== null) { cancelAnimationFrame(scrubRafRef.current); scrubRafRef.current = null; }
    pendingScrubRef.current = null;
    const g = gesture.current;
    gesture.current = null;
    if (!g) return;
    if (g.timer) window.clearTimeout(g.timer);

    if (g.mode === "hold") {
      holdRef.current = false;
      setHoldSpeed(false);
      if (!cancelled && lockArmedRef.current) {
        setSpeedLock(true);
        toast("已锁定 2.0x 倍速 · 点顶部标签解除", "info");
      }
      lockArmedRef.current = false;
      setLockArmed(false);
      return;
    }
    if (g.mode === "scrub") {
      const target = scrubTarget.current;
      setScrub(null);
      scrubTarget.current = null;
      if (!cancelled && target != null) {
        timeRef.current = target;
        liveRef.current = { id: curId, ep: curEp, dur: duration, t: target };
        playbackProgressStore.setTime(target);
        videoRef.current?.seek(target, "mobile_gesture");
        if (curId && duration > 0) addHistory(curId, curEp, target, duration);
      }
      return;
    }

    if (cancelled || g.mode !== "idle") return;
    const moveDist = e ? Math.hypot(e.clientX - g.x, e.clientY - g.y) : 0;
    if (Date.now() - g.t < 320 && moveDist < 16) {
      if (clean) { setClean(false); return; }
      if (hudVisible) {
        clearHudTimer();
        setHudVisible(false);
      } else {
        revealHud();
      }
    }
  };

  useEffect(() => {
    if (!active || controlsLocked) onUp(undefined, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, controlsLocked]);

  useEffect(() => () => {
    if (gesture.current?.timer) window.clearTimeout(gesture.current.timer);
    if (scrubRafRef.current !== null) { cancelAnimationFrame(scrubRafRef.current); scrubRafRef.current = null; }
    if (zoomRafRef.current !== null) { cancelAnimationFrame(zoomRafRef.current); zoomRafRef.current = null; }
    pendingScrubRef.current = null;
    pendingZoomRef.current = null;
    gesture.current = null;
  }, [playKey]);

  const lockControls = () => { setPanel(null); setControlsLocked(true); };

  const { syncPosition } = useMediaSession({
    active: active && hasVideo && !!playUrl,
    title: meta.title,
    episodeLabel: episodes.length > 0 ? `第 ${curEp} 集` : undefined,
    poster: posterUrl,
    paused,
    duration,
    playbackRate: effRate,
    getCurrentTime: () => timeRef.current,
    onPlay: () => videoRef.current?.play(),
    onPause: () => videoRef.current?.pause(),
    onPrev: handlePrevEpisodeOrVideo,
    onNext: handleNextEpisodeOrVideo,
    onSeekTo: (target) => {
      timeRef.current = target;
      liveRef.current = { id: curId, ep: curEp, dur: duration, t: target };
      playbackProgressStore.setTime(target);
      videoRef.current?.seek(target, "media_session");
      if (curId && duration > 0) addHistory(curId, curEp, target, duration);
    },
  });
  syncPositionRef.current = syncPosition;

  if (!videoIds.length) {
    return (
      <div className="absolute inset-0 bg-bg flex items-center justify-center">
        <div className="w-9 h-9 spinner" />
      </div>
    );
  }

  const effectiveFit: "contain" | "cover" = isDesktop
    ? "contain"
    : isLandscapeVideo
      ? (fs || vpLandscape ? "contain" : portraitFit)
      : (vpLandscape ? "contain" : portraitFit);

  const stageAspectClass = media3Pip
    ? "fixed inset-0 z-45 bg-transparent overflow-hidden"
    : fs
      ? (rotated ? "fs-landscape" : "fs-immersive")
      : isDesktop
        ? "relative flex-1 min-w-0 bg-black overflow-hidden"
        : `relative w-full shrink-0 bg-black overflow-hidden ${vsize.h > vsize.w ? "h-[min(52vh,400px)]" : "aspect-video max-h-[42vh]"}`;

  const videoStage = (
    <div
      ref={stageRef}
      onPointerMove={() => { if (isDesktop) wake(); }}
      className={`${stageAspectClass} player-root ${isDesktop ? "player-surface" : ""} ${controlsLocked ? "is-locked" : ""} ${theater ? "is-theater" : ""} ${isDesktop && idle ? "is-idle" : ""}`}
    >
      <div className="absolute inset-0" inert={controlsLocked}>
        {playUrl || (capabilities.backend === "android-media3" && hasVideo) ? (
          <div
            className="absolute inset-0 overflow-hidden"
            style={{ touchAction: "none", overscrollBehavior: "contain" }}
            onTouchStart={onTouchStart}
            onTouchMove={onTouchMove}
            onTouchEnd={onTouchEnd}
            onTouchCancel={onTouchEnd}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={(e) => onUp(e, false)}
            onPointerCancel={(e) => onUp(e, true)}
            onLostPointerCapture={(e) => onUp(e, true)}
          >
            <VideoSurface
              ref={videoRef}
              src={playUrl}
              poster={fs ? undefined : posterUrl}
              autoPlay
              active={active}
              diagnosticContext={{ active, view: mode, kind, video_id: curId, episode: curEp }}
              muted={muted}
              volume={volume}
              rate={effRate}
              fit={effectiveFit}
              scale={zoom.scale}
              panX={zoom.x}
              panY={zoom.y}
              isGesturing={zoom.gesturing}
              onClick={() => { if (isDesktop) videoRef.current?.toggle(); }}
              onTime={onTimeTick}
              onDuration={onDurationTick}
              onSize={(w, h) => setVsize({ w, h })}
              onPlaying={() => dispatchMachine({ type: "PLAYING" })}
              onPause={() => { persistLiveProgress(); dispatchMachine({ type: "PAUSE" }); }}
              onWaiting={() => dispatchMachine({ type: "WAITING" })}
              onSeeked={(isPaused) => dispatchMachine({ type: "SEEKED", paused: isPaused })}
              onEnded={() => handlePlaybackEnded(false)}
              onError={(m) => dispatchMachine({ type: "ERROR", error: m })}
            />
          </div>
        ) : (
          <div className="absolute inset-0 bg-black flex items-center justify-center">
            {posterUrl && <img src={posterUrl} alt="" className="w-full h-full object-contain opacity-45" />}
          </div>
        )}

        {!playUrl && !!err && (
          <CinemaErrorOverlay
            err={err}
            switchingLine={switchingLine}
            canFailover={restPoolAvailable}
            onRetry={() => { dispatchMachine({ type: "RETRY" }); setPlayTry((n) => n + 1); }}
            onFailover={handleFailoverLine}
          />
        )}

        {!isDesktop && !media3Pip && scrub && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center pointer-events-none" style={{ background: "rgba(0,0,0,.28)" }}>
            <span className="text-[24px] font-bold hg-ink tabular-nums hg-ov-shadow">{fmtTime(scrub.target)}</span>
            <span className="text-[11px] hg-ink-4 mt-0.5 tabular-nums">/ {fmtTime(duration)}</span>
            <div className="mt-3 w-[60%] h-[3px] rounded-full overflow-hidden" style={{ background: "rgba(255,255,255,.25)" }}>
              <div className="h-full bg-primary" style={{ width: `${scrub.pct}%` }} />
            </div>
          </div>
        )}

        {paused && !err && !media3Pip && (
          <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
            <button
              type="button"
              aria-label="继续播放"
              onClick={(e) => {
                e.stopPropagation();
                videoRef.current?.play();
              }}
              className="pointer-events-auto w-14 h-14 rounded-full flex items-center justify-center backdrop-blur-md pressable elev-2 bg-black/55 border border-white/20"
            >
              <IPlayF size={26} className="text-white ml-0.5" />
            </button>
          </div>
        )}

        {waiting && !err && !paused && !media3Pip && (
          <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
            <div className="w-8 h-8 spinner" />
          </div>
        )}

        {err && !!playUrl && !media3Pip && (
          <CinemaErrorOverlay
            err={err}
            switchingLine={switchingLine}
            canFailover={restPoolAvailable}
            onRetry={() => { dispatchMachine({ type: "RETRY" }); videoRef.current?.reload(); }}
            onFailover={handleFailoverLine}
          />
        )}

        {!isDesktop && !media3Pip && (holdSpeed || ((speedLock || rate !== 1) && (!fs || hudVisible))) && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (speedLock) { setSpeedLock(false); toast("已解除倍速锁定", "info"); }
              else if (rate !== 1 && !holdSpeed) setRate(1);
            }}
            className={`absolute left-1/2 -translate-x-1/2 z-30 flex items-center gap-1 px-3 h-7 rounded-full backdrop-blur-md text-[11px] font-bold elev-1 pressable ${
              speedLock ? "bg-primary text-on-primary border border-white/20" : "hg-chip hg-gold"
            }`}
            style={{ top: fs ? (rotated || vpLandscape ? 14 : "calc(var(--sat, 0px) + 52px)") : 10 }}
          >
            <IBoltF size={12} />
            <span>{effRate}x {speedLock ? "已锁定" : holdSpeed ? "倍速中" : "倍速"}</span>
          </button>
        )}

        {!isDesktop && !media3Pip && holdSpeed && (
          <div
            className={`absolute left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-3.5 h-9 rounded-xl backdrop-blur-md elev-2 transition-all ${
              lockArmed ? "bg-primary text-on-primary scale-105" : "hg-chip-strong hg-ink-2"
            }`}
            style={{ top: "38%" }}
          >
            <ILockF size={15} />
            <span className="text-[12px] font-bold">{lockArmed ? "松开锁定 2.0x" : "上滑锁定倍速"}</span>
          </div>
        )}

        {/* 移动端非全屏内嵌播放器简洁底条 */}
        {!isDesktop && !fs && !clean && !controlsLocked && !media3Pip && (
          <div
            className={`absolute inset-x-0 bottom-0 z-20 pt-6 pb-1.5 transition-opacity duration-200 ${
              hudVisible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"
            }`}
            style={{ background: "linear-gradient(0deg, rgba(0,0,0,0.78) 0%, transparent 100%)" }}
            onPointerDown={(e) => { e.stopPropagation(); revealHud(); }}
          >
            <MobileFeedMiniBar
              duration={duration}
              paused={paused}
              onInteract={revealHud}
              onTogglePlay={() => videoRef.current?.toggle()}
              onSeek={(target) => {
                dispatchMachine({ type: "SEEKING", target });
                timeRef.current = target;
                liveRef.current = { id: curId, ep: curEp, dur: duration, t: target };
                playbackProgressStore.setTime(target);
                videoRef.current?.seek(target, "mobile_bar");
                if (curId && duration > 0) addHistory(curId, curEp, target, duration);
              }}
              onTrace={(event, data) => videoRef.current?.trace(event, data)}
            />
            <div className="flex items-center gap-2 px-4 pt-0.5 text-white">
              <button
                type="button"
                onClick={cycleRate}
                className={`px-2 py-0.5 rounded-full text-[10.5px] font-bold border pressable tabular-nums ${
                  effRate !== 1 ? "bg-primary text-on-primary border-white/20" : "bg-black/45 border-white/15 text-white/85"
                }`}
              >
                {effRate}x
              </button>
              <button
                type="button"
                onClick={() => updatePortraitFit((f) => (f === "contain" ? "cover" : "contain"))}
                className="px-2 py-0.5 rounded-full bg-black/45 border border-white/15 text-[10.5px] font-semibold text-white/85 pressable"
              >
                {portraitFit === "cover" ? "满屏" : "原画"}
              </button>
              <div className="flex-1" />
              {capabilities.supportsPip && (
                <button
                  type="button"
                  onClick={togglePip}
                  aria-label="画中画"
                  className="w-7 h-7 rounded-full bg-black/45 border border-white/15 flex items-center justify-center pressable"
                >
                  <IPip size={14} />
                </button>
              )}
              <button
                type="button"
                onClick={enterFs}
                aria-label="全屏观看"
                className="w-7 h-7 rounded-full bg-black/45 border border-white/15 flex items-center justify-center pressable"
              >
                <IExpand size={14} />
              </button>
            </div>
          </div>
        )}

        {/* 移动端全屏 HUD */}
        {!isDesktop && fs && !clean && !controlsLocked && !media3Pip && (
          <>
            <div
              className={`absolute right-4 z-40 flex items-center gap-2 transition-opacity duration-250 ${
                hudVisible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"
              }`}
              style={{ top: rotated || vpLandscape ? 14 : "calc(var(--sat, 0px) + 8px)" }}
              onPointerDown={(e) => { e.stopPropagation(); revealHud(); }}
            >
              <button
                type="button"
                onClick={() => setPanel("sleep")}
                aria-label="睡眠定时"
                className={`hg-chip-strong w-9 h-9 rounded-full backdrop-blur-md flex items-center justify-center pressable ${sleepTimerMinutes !== null ? "text-amber" : ""}`}
              >
                <IClock size={17} />
              </button>
              <button
                type="button"
                onClick={toggleMuteSync}
                aria-label={muted ? "取消静音" : "静音"}
                className="hg-chip-strong w-9 h-9 rounded-full backdrop-blur-md flex items-center justify-center pressable"
              >
                {muted ? <IVolMute size={17} /> : <IVol size={17} />}
              </button>
              <button
                type="button"
                onClick={lockControls}
                aria-label="锁定播放控制"
                className="hg-chip-strong w-9 h-9 rounded-full backdrop-blur-md flex items-center justify-center pressable"
              >
                <ILockF size={17} />
              </button>
              <button
                type="button"
                onClick={exitFs}
                aria-label="退出全屏"
                className="hg-chip-strong w-9 h-9 rounded-full backdrop-blur-md flex items-center justify-center pressable"
              >
                <ICompress size={18} />
              </button>
            </div>
            <MobileFullscreenControls
              rotated={rotated}
              vpLandscape={vpLandscape}
              title={meta.title}
              episodeLabel={episodes.length > 0 ? `第 ${curEp}/${episodes.length} 集` : undefined}
              zoomScale={zoom.scale}
              duration={duration}
              paused={paused}
              rate={rate}
              effRate={effRate}
              speedLock={speedLock}
              visible={hudVisible}
              hasEpisodes={episodes.length > 0}
              hasNext={episodes.some((e) => e.ep_num === curEp + 1) || index < videoIds.length - 1}
              setSpeedLock={setSpeedLock}
              setRate={setRate}
              onTogglePlay={() => videoRef.current?.toggle()}
              onSeek={(target) => {
                dispatchMachine({ type: "SEEKING", target });
                timeRef.current = target;
                liveRef.current = { id: curId, ep: curEp, dur: duration, t: target };
                playbackProgressStore.setTime(target);
                videoRef.current?.seek(target, "mobile_bar");
                if (curId && duration > 0) addHistory(curId, curEp, target, duration);
              }}
              onOpenEpisodes={() => setPanel("episodes")}
              onNext={handleNextEpisodeOrVideo}
              onExitFs={exitFs}
              onResetZoom={() => setZoom({ scale: 1, x: 0, y: 0, gesturing: false })}
              onInteract={revealHud}
              onTrace={(event, data) => videoRef.current?.trace(event, data)}
            />
          </>
        )}

        {/* 桌面播放控制条（保留 .player-root > .desktop-controls 精确命中契约） */}
        {isDesktop && !media3Pip && (
          <PlayerControls
            paused={paused}
            duration={duration}
            rate={rate}
            muted={muted}
            volume={volume}
            theater={theater}
            fullscreen={fullscreen}
            visible={active && !idle}
            seekEnabled={active && !controlsLocked}
            seekKey={playKey}
            nextDisabled={!episodes.some((e) => e.ep_num === curEp + 1) && index >= videoIds.length - 1}
            nextTitle={episodes.some((e) => e.ep_num === curEp + 1) ? "下一集" : "下一部"}
            onToggle={() => videoRef.current?.toggle()}
            onSeek={(t, source) => {
              dispatchMachine({ type: "SEEKING", target: t });
              videoRef.current?.seek(t, source);
              timeRef.current = t;
              liveRef.current = { id: curId, ep: curEp, dur: duration, t };
              playbackProgressStore.setTime(t);
              if (curId && duration > 0) addHistory(curId, curEp, t, duration);
            }}
            onSeekInteraction={(phase, input, target, pointerTarget) =>
              videoRef.current?.trace(`seek.input.${phase}`, { input, target, pointer_target: pointerTarget })
            }
            onRate={(r) => { setRate(r); videoRef.current?.rate(r); }}
            onMute={toggleMuteSync}
            onVolume={(v) => setVolume(v)}
            onPip={togglePip}
            onLock={lockControls}
            onTheater={() => setTheater((v) => !v)}
            onFullscreen={toggleFull}
            onNext={handleNextEpisodeOrVideo}
            sleepTimerMinutes={sleepTimerMinutes}
            sleepTimerDeadline={sleepTimerDeadline}
            onSleepTimer={(m) => {
              setSleepTimer(m);
              toast(m === null ? "已关闭睡眠定时" : m === -1 ? "已开启：本集播完暂停" : `已设置睡眠定时：${m} 分钟`, "ok");
            }}
          />
        )}
      </div>

      {screenDim > 0 && (
        <div
          className="absolute inset-0 pointer-events-none z-[35] bg-black transition-opacity"
          style={{ opacity: screenDim }}
        />
      )}
      {controlsLocked && fs && !media3Pip && (
        <PlaybackLock active={active} onUnlock={() => { setControlsLocked(false); wake(); }} />
      )}
    </div>
  );

  return (
    <div ref={feedRootRef} className="hg-player-ui absolute inset-0 overflow-hidden bg-bg flex flex-col">
      {/* 桌面端简洁剧院顶栏 */}
      {isDesktop && !fullscreen && !controlsLocked && !media3Pip && (
        <header className="shrink-0 h-12 px-4 bg-s1 border-b border-line flex items-center gap-3">
          {mode === "context" && onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="返回"
              className="w-8 h-8 rounded-full bg-s2 border border-line flex items-center justify-center text-on hover:bg-s3 pressable"
            >
              <IBack size={17} />
            </button>
          )}
          <div className="min-w-0 flex-1 flex items-center gap-2">
            <span className="text-[14px] font-bold text-on truncate">{meta.title || title || "正在播放"}</span>
            {episodes.length > 0 && (
              <span className="shrink-0 px-2 py-0.5 rounded-full bg-s2 border border-line text-[11px] font-semibold text-primary tabular-nums">
                第 {curEp}/{episodes.length} 集
              </span>
            )}
          </div>
          {videoIds.length > 1 && (
            <div className="flex items-center gap-1 bg-s2 border border-line rounded-full p-0.5 text-[11px]">
              <button
                type="button"
                disabled={index <= 0}
                onClick={() => go(-1)}
                className="px-2.5 h-6 rounded-full hover:bg-s3 text-on disabled:opacity-40 pressable"
              >
                上一部
              </button>
              <span className="px-1.5 text-mut tabular-nums">{index + 1}/{videoIds.length}</span>
              <button
                type="button"
                disabled={index >= videoIds.length - 1}
                onClick={() => go(1)}
                className="px-2.5 h-6 rounded-full hover:bg-s3 text-on disabled:opacity-40 pressable"
              >
                下一部
              </button>
            </div>
          )}
          {restPoolAvailable && (
            <div className="inline-flex items-center h-8 rounded-full bg-s2 border border-line overflow-hidden">
              <button
                type="button"
                disabled={switchingLine}
                onClick={() => setLinePickerOpen(true)}
                className="h-full px-2.5 flex items-center gap-1.5 text-[11.5px] font-medium text-on hover:bg-s3 transition-colors disabled:opacity-60"
                title="选择线路"
              >
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  switchingLine ? "bg-amber animate-pulse" : err ? "bg-danger" : waiting && !paused ? "bg-amber" : "bg-mint"
                }`} />
                <span className="max-w-[116px] truncate">{switchingLine ? "切线中…" : hostOf(rawLineKey || "") || "线路"}</span>
              </button>
              <button
                type="button"
                disabled={switchingLine}
                onClick={handleFailoverLine}
                aria-label="一键切换备用线路"
                title="一键切换备用线路"
                className="h-full px-2 border-l border-line text-mut hover:text-on hover:bg-s3 transition-colors disabled:opacity-60"
              >
                <IRefresh size={13} className={switchingLine ? "animate-spin" : ""} />
              </button>
            </div>
          )}
          <button
            type="button"
            onClick={onFav}
            aria-pressed={isFav(curId)}
            className={`px-3 h-8 rounded-full border text-[11.5px] font-semibold flex items-center gap-1.5 pressable ${
              isFav(curId) ? "bg-pc text-primary" : "bg-s2 border-line text-on hover:bg-s3"
            }`}
            style={isFav(curId) ? { borderColor: "var(--p-primary-30)" } : undefined}
          >
            {isFav(curId) ? <IStarF size={14} className="text-amber" /> : <IStar size={14} />}
            <span>{isFav(curId) ? "已追剧" : "追剧"}</span>
          </button>
          {!theater && (
            <button
              type="button"
              onClick={() => setDockOpen((v) => !v)}
              className={`px-3 h-8 rounded-full border text-[11.5px] font-semibold flex items-center gap-1.5 pressable ${
                dockOpen ? "bg-s3 border-line text-on" : "bg-s2 border-line text-mut hover:text-on"
              }`}
            >
              <IList size={14} />
              <span>{dockOpen ? "收起选集" : "展开选集"}</span>
            </button>
          )}
        </header>
      )}

      {/* 移动端非全屏影院顶栏 */}
      {!isDesktop && !fs && !controlsLocked && !media3Pip && (
        <header
          className="shrink-0 px-3 pb-2 bg-black text-white flex items-center gap-2 border-b border-white/10"
          style={{ paddingTop: "calc(var(--sat, 0px) + 6px)" }}
        >
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="返回"
              className="shrink-0 w-9 h-9 rounded-full bg-white/10 flex items-center justify-center text-white pressable"
            >
              <IBack size={19} />
            </button>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-bold truncate">{meta.title || title}</div>
            {episodes.length > 0 && (
              <div className="text-[10.5px] text-white/65 tabular-nums">第 {curEp} / {episodes.length} 集</div>
            )}
          </div>
          <button
            type="button"
            onClick={toggleMuteSync}
            aria-label={muted ? "取消静音" : "静音"}
            className="shrink-0 w-9 h-9 rounded-full bg-white/10 flex items-center justify-center text-white pressable"
          >
            {muted ? <IVolMute size={17} /> : <IVol size={17} />}
          </button>
          <button
            type="button"
            onClick={lockControls}
            aria-label="锁定播放控制"
            className="shrink-0 w-9 h-9 rounded-full bg-white/10 flex items-center justify-center text-white pressable"
          >
            <ILockF size={16} />
          </button>
        </header>
      )}

      {/* 主区域：桌面双栏（播放舞台 + 右侧选集详情）/ 移动上下结构（舞台 + 详情选集滚动） */}
      <div className={`flex-1 flex min-h-0 ${isDesktop ? "flex-row" : "flex-col"}`}>
        {videoStage}

        {isDesktop && !fullscreen && !theater && dockOpen && !media3Pip && (
          <DesktopCinemaDock
            tab={dockTab}
            onTab={setDockTab}
            videoId={curId}
            kind={kind}
            title={meta.title}
            desc={meta.desc}
            author={meta.author}
            authorId={meta.authorId}
            score={meta.score}
            hot={meta.hot}
            episodes={episodes}
            currentEp={curEp}
            followed={meta.authorId > 0 && follows.includes(meta.authorId)}
            commentCount={meta.comment}
            restPoolAvailable={restPoolAvailable}
            skipHead={skipRule?.head}
            skipTail={skipRule?.tail}
            onSelectEp={pickEp}
            onToggleFollow={onFollow}
            onToggleSkipHead={onToggleSkipHead}
            onToggleSkipTail={onToggleSkipTail}
            onClose={() => setDockOpen(false)}
          />
        )}

        {!isDesktop && !fs && !media3Pip && (
          <CinemaDetailShelf
            videoId={curId}
            kind={kind}
            title={meta.title}
            desc={meta.desc}
            author={meta.author}
            authorId={meta.authorId}
            score={meta.score}
            hot={meta.hot}
            totalEpisodes={meta.total}
            episodes={episodes}
            currentEp={curEp}
            faved={isFav(curId)}
            followed={meta.authorId > 0 && follows.includes(meta.authorId)}
            restPoolAvailable={restPoolAvailable}
            hasVideo={hasVideo}
            commentCount={meta.comment}
            skipHead={skipRule?.head}
            skipTail={skipRule?.tail}
            switchingLine={switchingLine}
            sleepTimerMinutes={sleepTimerMinutes}
            sleepTimerDeadline={sleepTimerDeadline}
            playlistCount={videoIds.length}
            playlistIndex={index}
            onSelectEp={pickEp}
            onToggleFav={onFav}
            onToggleFollow={onFollow}
            onToggleSkipHead={onToggleSkipHead}
            onToggleSkipTail={onToggleSkipTail}
            onFailoverLine={handleFailoverLine}
            onCancelSleepTimer={() => { setSleepTimer(null); toast("已取消睡眠定时", "ok"); }}
            onSetSleepTimer={(m) => {
              setSleepTimer(m);
              toast(m === null ? "已关闭睡眠定时" : m === -1 ? "已开启：本集播完暂停" : `已设置睡眠定时：${m} 分钟`, "ok");
            }}
            onOpenArticle={() => setPanel("article")}
            onPrevVideo={() => go(-1)}
            onNextVideo={() => go(1)}
          />
        )}
      </div>

      {/* 移动端全屏态下的选集 / 评论 / 正文抽屉 */}
      {!isDesktop && !media3Pip && (
        <>
          <Sheet open={panel === "episodes"} onClose={() => setPanel(null)} rotated={rotated}>
            <div className="flex flex-col" style={{ height: rotated ? "82dvw" : "68vh" }}>
              <EpisodesPanel
                videoId={curId}
                episodes={episodes}
                current={curEp}
                onPick={pickEp}
                onClose={() => setPanel(null)}
                skipHead={skipRule?.head}
                skipTail={skipRule?.tail}
                onToggleSkipHead={onToggleSkipHead}
                onToggleSkipTail={onToggleSkipTail}
              />
            </div>
          </Sheet>
          {restPoolAvailable && (
            <Sheet open={panel === "comments"} onClose={() => setPanel(null)} rotated={rotated}>
              <div className="flex flex-col" style={{ height: rotated ? "82dvw" : "68vh" }}>
                <CommentsPanel videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
              </div>
            </Sheet>
          )}
          <Sheet open={panel === "article"} onClose={() => setPanel(null)} rotated={rotated}>
            <div className="flex flex-col" style={{ height: rotated ? "84dvw" : "78vh" }}>
              <ArticlePanel title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={() => setPanel(null)} />
            </div>
          </Sheet>
          <Sheet open={panel === "sleep"} onClose={() => setPanel(null)} rotated={rotated}>
            <div className="p-4 pb-6">
              <div className="text-[15px] font-bold text-on mb-3">睡眠定时关闭</div>
              <div className="grid grid-cols-3 gap-2">
                {([
                  [null, "关闭"],
                  [15, "15 分钟"],
                  [30, "30 分钟"],
                  [45, "45 分钟"],
                  [60, "60 分钟"],
                  [-1, "本集播完"],
                ] as const).map(([val, label]) => (
                  <button
                    key={String(val)}
                    type="button"
                    onClick={() => {
                      setSleepTimer(val);
                      setPanel(null);
                      toast(val === null ? "已关闭睡眠定时" : val === -1 ? "已开启：本集播完暂停" : `已设置睡眠定时：${label}`, "ok");
                    }}
                    className={`h-11 rounded-[12px] text-[13px] font-semibold pressable transition-colors ${
                      sleepTimerMinutes === val ? "bg-primary text-on-primary" : "bg-s2 text-on hover:bg-s3"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </Sheet>
        </>
      )}
      {isDesktop && restPoolAvailable && (
        <LinePicker open={linePickerOpen} onClose={() => setLinePickerOpen(false)} />
      )}

      {controlsLocked && !fs && !media3Pip && (
        <PlaybackLock active={active} onUnlock={() => { setControlsLocked(false); wake(); }} />
      )}
    </div>
  );
}
