import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { fmtTime } from "../api";
import {
  fetchCategoryPage,
  fetchFeedPage,
  fetchRanks,
  fetchSearchPage,
  fetchVideoDetail,
  getActiveLineKey,
} from "../queries";
import type { Detail, RankItem, VideoCard } from "../types";
import { useStore } from "../store";
import { Masonry, RowCard, SkeletonRowCard, SkeletonWaterfallCard } from "../components/cards";
import { Img } from "../components/ui";
import { IChevR, IClose, IFireF, IPlayF, IRefresh, ISearch, ISparkF, IStarsF, Logo } from "../icons";

function rankItemToVideoCard(r: RankItem): VideoCard {
  return {
    id: r.video_id,
    title: r.title,
    cover: r.cover,
    tags: r.tags || [],
    score: r.score || 0,
    episode_count: r.episode_count || 1,
    total_episodes: r.episode_count || 1,
    hot: r.metrics?.play || r.metric_value || 0,
    like_count: r.metrics?.like || 0,
    collect_count: r.metrics?.collect || 0,
    comment_count: r.metrics?.comment || 0,
    is_finished: r.is_finished,
    is_original: 0,
  };
}

type ChipItem = {
  id: string;
  label: string;
  type: "all" | "channel" | "search";
  tag?: string;
};

const CATEGORY_CHIPS: readonly ChipItem[] = [
  { id: "all", label: "全部精选", type: "all" },
  { id: "ai-duanju", label: "AI短剧", type: "channel" },
  { id: "ai-manju", label: "AI漫剧", type: "channel" },
  { id: "ai-huanlian", label: "AI换脸", type: "channel" },
  { id: "ai-mogai", label: "AI魔改", type: "channel" },
  { id: "战神", label: "战神逆袭", type: "search", tag: "战神" },
  { id: "都市", label: "都市爽剧", type: "search", tag: "都市" },
  { id: "古装", label: "古装甜宠", type: "search", tag: "古装" },
  { id: "反转", label: "高能反转", type: "search", tag: "反转" },
];

/** 首页海报选剧大厅视图 */
export default function HomeHallView({ wide = false }: { active: boolean; bottomInset: number; wide?: boolean }) {
  const { history, getProgress, push, setTab, toast, lineBase, sourceEpoch } = useStore(
    useShallow((s) => ({
      history: s.history,
      getProgress: s.getProgress,
      push: s.push,
      setTab: s.setTab,
      toast: s.toast,
      lineBase: s.lineBase,
      sourceEpoch: s.sourceEpoch,
    })),
  );
  const lineKey = lineBase || getActiveLineKey();
  const loadKey = `${sourceEpoch}|${lineBase}`;

  const [hotVideos, setHotVideos] = useState<VideoCard[]>([]);
  const [discoverVideos, setDiscoverVideos] = useState<VideoCard[]>([]);
  const [discoverPage, setDiscoverPage] = useState(1);
  const [loadingDiscover, setLoadingDiscover] = useState(false);
  const [discoverHasMore, setDiscoverHasMore] = useState(true);
  const [discoverMoreErr, setDiscoverMoreErr] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [activeCategory, setActiveCategory] = useState<string>("all");
  const [categoryLoading, setCategoryLoading] = useState(false);
  const [heroDismissed, setHeroDismissed] = useState(false);
  const [lastWatchedDetail, setLastWatchedDetail] = useState<Detail | null>(null);
  const [hallLoading, setHallLoading] = useState(true);
  const [hallError, setHallError] = useState<string | null>(null);
  const lastLoadKeyRef = useRef<string | null>(null);
  const loadKeyRef = useRef(loadKey);
  loadKeyRef.current = loadKey;
  const categoryReqRef = useRef(0);
  const shuffleReqRef = useRef(0);
  const loadMoreReqRef = useRef(0);
  const discoverWriteSeqRef = useRef(0);
  const shuffleBusyRef = useRef(false);
  const loadMoreBusyRef = useRef(false);
  const hallInitSeqRef = useRef(0);

  const latestWatch = history.length > 0 ? history[0] : null;

  useEffect(() => {
    let alive = true;
    if (!latestWatch?.id) {
      setLastWatchedDetail(null);
      return;
    }
    fetchVideoDetail(latestWatch.id, lineKey)
      .then((detail) => {
        if (alive) setLastWatchedDetail(detail);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [latestWatch?.id, lineKey]);

  const initHall = useCallback(async (force = false) => {
    const seq = ++hallInitSeqRef.current;
    const startKey = loadKeyRef.current;
    setHallLoading(true);
    setHallError(null);
    let lastErr = "";
    let hotList: VideoCard[] = [];
    let discList: VideoCard[] = [];
    try {
      const rankItems = await fetchRanks("hot", lineKey).catch((e) => {
        lastErr = (e as Error)?.message || "榜单加载失败";
        return null;
      });
      if (seq !== hallInitSeqRef.current || loadKeyRef.current !== startKey) return;
      if (rankItems?.length) {
        hotList = rankItems.map(rankItemToVideoCard);
        setHotVideos(hotList);
      } else {
        const feedRes = await fetchFeedPage(1, 10, { force, lineKey }).catch((e) => {
          lastErr = (e as Error)?.message || lastErr || "热播加载失败";
          return null;
        });
        if (seq !== hallInitSeqRef.current || loadKeyRef.current !== startKey) return;
        if (feedRes?.items?.length) {
          hotList = feedRes.items;
          setHotVideos(hotList);
        }
      }

      const randomStart = Math.floor(Math.random() * 20) + 1;
      const discRes = await fetchFeedPage(randomStart, 12, { force, lineKey }).catch((e) => {
        lastErr = (e as Error)?.message || lastErr || "列表加载失败";
        return null;
      });
      if (seq !== hallInitSeqRef.current || loadKeyRef.current !== startKey) return;
      if (discRes?.items?.length) {
        discList = discRes.items;
        setDiscoverVideos(discList);
        setDiscoverPage(randomStart);
      }

      if (hotList.length === 0 && discList.length === 0) {
        setHallError(lastErr || "暂未获取到短剧内容，请检查网络或切换线路");
      }
    } catch (e) {
      if (seq === hallInitSeqRef.current && loadKeyRef.current === startKey) {
        setHallError((e as Error)?.message || "加载失败，请重试");
      }
    } finally {
      if (seq === hallInitSeqRef.current && loadKeyRef.current === startKey) {
        setHallLoading(false);
      }
    }
  }, [lineKey]);

  useEffect(() => {
    if (lastLoadKeyRef.current === loadKey) return;
    const isInitial = lastLoadKeyRef.current === null;
    lastLoadKeyRef.current = loadKey;
    if (!isInitial) {
      categoryReqRef.current++;
      shuffleReqRef.current++;
      loadMoreReqRef.current++;
      discoverWriteSeqRef.current++;
      shuffleBusyRef.current = false;
      loadMoreBusyRef.current = false;
      setActiveCategory("all");
      setCategoryLoading(false);
      setRefreshing(false);
      setLoadingDiscover(false);
      setHotVideos([]);
      setDiscoverVideos([]);
      setLastWatchedDetail(null);
      setHeroDismissed(false);
      setDiscoverHasMore(true);
      setDiscoverMoreErr(false);
    }
    void initHall(!isInitial);
  }, [loadKey, initHall]);

  const handleSelectCategory = useCallback(async (chip: ChipItem) => {
    if (activeCategory === chip.id && chip.id !== "all") return;
    const reqId = ++categoryReqRef.current;
    shuffleReqRef.current++;
    loadMoreReqRef.current++;
    const writeSeq = ++discoverWriteSeqRef.current;
    const startKey = loadKeyRef.current;
    shuffleBusyRef.current = false;
    loadMoreBusyRef.current = false;
    setRefreshing(false);
    setLoadingDiscover(false);
    setActiveCategory(chip.id);
    setCategoryLoading(true);
    setDiscoverHasMore(true);
    setDiscoverMoreErr(false);
    try {
      if (chip.id === "all") {
        const randomStart = Math.floor(Math.random() * 25) + 1;
        const res = await fetchFeedPage(randomStart, 12, { lineKey });
        if (reqId === categoryReqRef.current && writeSeq === discoverWriteSeqRef.current && loadKeyRef.current === startKey) {
          setDiscoverVideos(res?.items || []);
          setDiscoverPage(randomStart);
        }
      } else if (chip.type === "channel") {
        const res = await fetchCategoryPage(chip.id, 1, 12, { lineKey });
        if (reqId === categoryReqRef.current && writeSeq === discoverWriteSeqRef.current && loadKeyRef.current === startKey) {
          setDiscoverVideos(res?.items || []);
          setDiscoverPage(1);
        }
      } else if (chip.type === "search") {
        const tag = chip.tag || chip.label || "短剧";
        const res = await fetchSearchPage(tag, 1, 12, { lineKey });
        if (reqId === categoryReqRef.current && writeSeq === discoverWriteSeqRef.current && loadKeyRef.current === startKey) {
          setDiscoverVideos(res?.items || []);
          setDiscoverPage(1);
        }
      }
    } catch (e) {
      if (reqId === categoryReqRef.current && writeSeq === discoverWriteSeqRef.current && loadKeyRef.current === startKey) {
        setDiscoverVideos([]);
        useStore.getState().toast((e as Error).message || "分类加载失败，请重试", "info");
      }
    } finally {
      if (reqId === categoryReqRef.current && loadKeyRef.current === startKey) {
        setCategoryLoading(false);
      }
    }
  }, [activeCategory, lineKey]);

  const handleShuffleDiscover = useCallback(async () => {
    if (shuffleBusyRef.current || categoryLoading) return;
    shuffleBusyRef.current = true;
    const reqId = ++shuffleReqRef.current;
    loadMoreReqRef.current++;
    const writeSeq = ++discoverWriteSeqRef.current;
    const startKey = loadKeyRef.current;
    loadMoreBusyRef.current = false;
    setLoadingDiscover(false);
    setRefreshing(true);
    try {
      const chip = CATEGORY_CHIPS.find((c) => c.id === activeCategory);
      if (!chip || chip.id === "all") {
        const randomPage = Math.floor(Math.random() * 60) + 1;
        const res = await fetchFeedPage(randomPage, 12, { force: true, lineKey });
        if (reqId !== shuffleReqRef.current || writeSeq !== discoverWriteSeqRef.current || loadKeyRef.current !== startKey) return;
        if (res?.items?.length) {
          setDiscoverVideos(res.items);
          setDiscoverPage(randomPage);
          toast("已为您换了一批精选短剧", "ok");
        } else {
          toast("暂未获取到更多内容，请稍后再试", "info");
        }
      } else if (chip.type === "channel") {
        const randomPage = Math.floor(Math.random() * 8) + 1;
        const res = await fetchCategoryPage(chip.id, randomPage, 12, { force: true, lineKey });
        if (reqId !== shuffleReqRef.current || writeSeq !== discoverWriteSeqRef.current || loadKeyRef.current !== startKey) return;
        if (res?.items?.length) {
          setDiscoverVideos(res.items);
          setDiscoverPage(randomPage);
          toast(`已换一批【${chip.label}】`, "ok");
        } else {
          toast("暂未获取到更多内容", "info");
        }
      } else {
        const tag = chip.tag || chip.label || "短剧";
        const randomPage = Math.floor(Math.random() * 6) + 1;
        const res = await fetchSearchPage(tag, randomPage, 12, { force: true, lineKey });
        if (reqId !== shuffleReqRef.current || writeSeq !== discoverWriteSeqRef.current || loadKeyRef.current !== startKey) return;
        if (res?.items?.length) {
          setDiscoverVideos(res.items);
          setDiscoverPage(randomPage);
          toast(`已换一批【${chip.label}】`, "ok");
        } else {
          toast("暂未获取到更多内容", "info");
        }
      }
    } catch (e) {
      if (reqId === shuffleReqRef.current && writeSeq === discoverWriteSeqRef.current && loadKeyRef.current === startKey) {
        toast((e as Error).message || "刷新失败", "info");
      }
    } finally {
      if (reqId === shuffleReqRef.current) {
        shuffleBusyRef.current = false;
        setRefreshing(false);
      }
    }
  }, [activeCategory, categoryLoading, lineKey, toast]);

  const handleLoadMoreDiscover = useCallback(async () => {
    if (loadMoreBusyRef.current || shuffleBusyRef.current || categoryLoading || !discoverHasMore) return;
    loadMoreBusyRef.current = true;
    const reqId = ++loadMoreReqRef.current;
    const writeSeq = discoverWriteSeqRef.current;
    const startKey = loadKeyRef.current;
    setLoadingDiscover(true);
    setDiscoverMoreErr(false);
    try {
      const nextPage = discoverPage + 1;
      const chip = CATEGORY_CHIPS.find((c) => c.id === activeCategory);
      let list: VideoCard[] = [];
      if (!chip || chip.id === "all") {
        const res = await fetchFeedPage(nextPage, 12, { lineKey });
        list = res?.items || [];
      } else if (chip.type === "channel") {
        const res = await fetchCategoryPage(chip.id, nextPage, 12, { lineKey });
        list = res?.items || [];
      } else if (chip.type === "search") {
        const tag = chip.tag || chip.label || "短剧";
        const res = await fetchSearchPage(tag, nextPage, 12, { lineKey });
        list = res?.items || [];
      }
      if (reqId !== loadMoreReqRef.current || writeSeq !== discoverWriteSeqRef.current || loadKeyRef.current !== startKey) return;
      if (list.length) {
        setDiscoverVideos((prev) => {
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...list.filter((x) => !seen.has(x.id))];
        });
        setDiscoverPage(nextPage);
      } else {
        setDiscoverHasMore(false);
      }
    } catch {
      if (reqId === loadMoreReqRef.current && writeSeq === discoverWriteSeqRef.current && loadKeyRef.current === startKey) {
        setDiscoverMoreErr(true);
      }
    } finally {
      if (reqId === loadMoreReqRef.current) {
        loadMoreBusyRef.current = false;
        setLoadingDiscover(false);
      }
    }
  }, [activeCategory, categoryLoading, discoverHasMore, discoverPage, lineKey]);

  const allCardIds = useMemo(() => {
    return Array.from(new Set([...discoverVideos.map((x) => x.id), ...hotVideos.map((x) => x.id)]));
  }, [discoverVideos, hotVideos]);

  const fallbackCard = useMemo(
    () =>
      latestWatch
        ? [...hotVideos, ...discoverVideos].find((v) => v.id === latestWatch.id) ?? null
        : null,
    [latestWatch, hotVideos, discoverVideos],
  );
  const activeLastDetail =
    latestWatch && lastWatchedDetail && lastWatchedDetail.id === latestWatch.id
      ? lastWatchedDetail
      : null;
  const continueTitle = activeLastDetail?.title || fallbackCard?.title || "";
  const continueCover = activeLastDetail?.cover || fallbackCard?.cover || "";

  const watchedPercent =
    latestWatch && latestWatch.dur > 0
      ? Math.min(100, Math.round((latestWatch.t / latestWatch.dur) * 100))
      : 0;

  const skeletonGridCls = `grid ${wide ? "grid-cols-3 xl:grid-cols-4" : "grid-cols-2"} gap-3`;

  const openFeedAt = (ids: number[], idx: number, feedTitle: string) => {
    const targetId = ids[idx];
    const progress = targetId ? getProgress(targetId) : undefined;
    push({
      kind: "feed",
      videoIds: ids,
      index: idx,
      title: feedTitle,
      startEp: progress?.ep,
      startTime: progress?.t,
    });
  };

  const handleQuickShufflePlay = useCallback(async () => {
    if (allCardIds.length > 0) {
      const shuffled = [...allCardIds];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      openFeedAt(shuffled, 0, "随心刷");
      return;
    }
    try {
      const randomPage = Math.floor(Math.random() * 40) + 1;
      const res = await fetchFeedPage(randomPage, 10, { lineKey });
      const ids = (res?.items || []).map((x) => x.id);
      if (ids.length > 0) openFeedAt(ids, 0, "随心刷");
      else useStore.getState().toast("暂无可播放剧集", "info");
    } catch {
      useStore.getState().toast("获取随心刷片单失败，请稍后重试", "info");
    }
  }, [allCardIds, lineKey]);

  return (
    <div className="absolute inset-0 bg-canvas flex flex-col text-on select-none">
      {/* 影院顶栏 */}
      <header
        className="shrink-0 z-20 px-4 pb-2.5 apple-glass-chrome border-b border-line"
        style={{ paddingTop: "calc(var(--sat, 0px) + 10px)" }}
      >
        <div className="max-w-4xl mx-auto flex items-center gap-2.5">
          {wide ? (
            <>
              <h1 className="text-[20px] font-bold tracking-[-0.025em] text-on">精选大厅</h1>
              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => { void handleQuickShufflePlay(); }}
                  className="h-8 px-3.5 rounded-full bg-primary text-on-primary text-[12px] font-semibold inline-flex items-center gap-1.5 pressable"
                >
                  <ISparkF size={13} />
                  <span>随心刷</span>
                </button>
                <button
                  type="button"
                  onClick={() => push({ kind: "ranks" })}
                  className="h-8 px-3.5 rounded-full bg-s2 hover:bg-s3 text-[12px] font-semibold text-on inline-flex items-center gap-1.5 pressable transition-colors"
                >
                  <IFireF size={13} className="text-amber" />
                  <span>热榜</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center gap-2 shrink-0">
                <Logo size={26} />
                <span className="text-[18px] font-bold tracking-[-0.025em] text-on">果果</span>
              </div>
              <button
                type="button"
                onClick={() => setTab("search")}
                aria-label="搜索"
                className="flex-1 ml-1 h-9 px-3 rounded-[10px] bg-s2 flex items-center gap-2 text-mut hover:text-on transition-colors pressable"
              >
                <ISearch size={15} strokeWidth={2} className="shrink-0" />
                <span className="text-[12.5px] truncate">搜索剧名、标签…</span>
              </button>
              <button
                type="button"
                onClick={() => { void handleQuickShufflePlay(); }}
                className="h-9 px-3 rounded-full bg-primary text-on-primary text-[12px] font-semibold inline-flex items-center gap-1 shrink-0 pressable"
              >
                <ISparkF size={13} />
                <span>随心刷</span>
              </button>
            </>
          )}
        </div>
      </header>

      {/* 大厅滚动内容区 */}
      <main
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 350) {
            void handleLoadMoreDiscover();
          }
        }}
        className="flex-1 scroll-y px-4 pt-3.5 max-w-4xl mx-auto w-full"
        style={{ paddingBottom: "calc(var(--sab, 0px) + 96px)" }}
      >
        {/* 1. 继续观看（影院级语义横幅） */}
        {latestWatch && (activeLastDetail || fallbackCard) && !heroDismissed && (
          <section className="mb-5 a-rise">
            <div className="flex items-center justify-between mb-2 px-0.5">
              <span className="text-[15px] font-bold tracking-[-0.015em] text-on">继续观看</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setHeroDismissed(true);
                }}
                aria-label="关闭继续观看提示"
                className="w-6 h-6 rounded-full bg-s2 border border-line text-mut hover:text-on flex items-center justify-center transition-colors pressable"
              >
                <IClose size={11} />
              </button>
            </div>

            <div
              role="button"
              tabIndex={0}
              onClick={() => {
                push({
                  kind: "feed",
                  videoIds: [latestWatch.id, ...allCardIds.filter((id) => id !== latestWatch.id)],
                  index: 0,
                  title: "继续观看",
                  startEp: latestWatch.ep,
                  startTime: latestWatch.t,
                });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  push({
                    kind: "feed",
                    videoIds: [latestWatch.id, ...allCardIds.filter((id) => id !== latestWatch.id)],
                    index: 0,
                    title: "继续观看",
                    startEp: latestWatch.ep,
                    startTime: latestWatch.t,
                  });
                }
              }}
              className="relative overflow-hidden rounded-[20px] bg-s1 apple-card-frame p-4 cursor-pointer group elev-2 active:scale-[0.99] transition-transform"
            >
              <div className="pointer-events-none absolute inset-0 overflow-hidden">
                <div className="absolute -inset-6 opacity-30 blur-2xl scale-110">
                  <Img src={continueCover} eager />
                </div>
                <div
                  className="absolute inset-0"
                  style={{ background: "linear-gradient(90deg, rgba(18,18,22,0.88) 0%, rgba(18,18,22,0.70) 55%, rgba(18,18,22,0.84) 100%)" }}
                />
              </div>
              <div className="relative flex items-center gap-4">
                <div className="relative w-[72px] aspect-[3/4] rounded-[11px] overflow-hidden bg-s2 apple-card-frame shrink-0 shadow-lg">
                  <Img src={continueCover} eager />
                  <div className="absolute inset-0 bg-black/20 flex items-center justify-center">
                    <span className="w-8 h-8 rounded-full apple-glass-hud text-white flex items-center justify-center group-hover:scale-110 transition-transform">
                      <IPlayF size={12} className="ml-0.5" />
                    </span>
                  </div>
                </div>

                <div className="flex-1 min-w-0">
                  <div className="text-[10.5px] font-semibold tracking-[0.04em] uppercase text-white/65">继续观看</div>
                  <div className="text-[17px] font-bold tracking-[-0.02em] text-white truncate mt-0.5">
                    {continueTitle}
                  </div>
                  <div className="text-[11.5px] text-white/75 mt-1.5 flex items-center gap-1.5 whitespace-nowrap overflow-hidden tabular-nums">
                    <span className="font-semibold text-white shrink-0">第 {latestWatch.ep} 集</span>
                    <span className="opacity-45 shrink-0">·</span>
                    <span className="shrink-0">
                      {latestWatch.t > 0 ? fmtTime(latestWatch.t) : "刚开始"}
                      {latestWatch.dur > 0 ? ` / ${fmtTime(latestWatch.dur)}` : ""}
                    </span>
                    {watchedPercent > 0 && (
                      <span className="text-amber font-semibold shrink-0">
                        <span className="opacity-45 mr-1">·</span>已看{watchedPercent}%
                      </span>
                    )}
                  </div>

                  <div className="mt-3 w-full h-[3.5px] rounded-full bg-white/18 overflow-hidden">
                    <div
                      className="h-full bg-white transition-all rounded-full"
                      style={{ width: `${Math.max(watchedPercent || 8, 4)}%` }}
                    />
                  </div>
                </div>

                <span className="px-4 h-9 rounded-full bg-white text-[#1D1D1F] text-[12.5px] font-bold inline-flex items-center gap-1 shrink-0 shadow-md transition-transform group-hover:scale-105">
                  <IPlayF size={10} />续播
                </span>
              </div>
            </div>
          </section>
        )}

        {/* 2. 分类快捷筛选栏 */}
        <div className="scroll-x -mx-4 px-4 scroll-pl-4 flex items-center gap-2 pb-2 mb-4 snap-x">
          {CATEGORY_CHIPS.map((chip) => {
            const isSelected = activeCategory === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                onClick={() => handleSelectCategory(chip)}
                className={`shrink-0 px-3.5 py-1.5 rounded-full text-[12px] font-semibold transition-all active:scale-95 snap-start ${
                  isSelected
                    ? "bg-on text-canvas shadow-xs"
                    : "bg-s2 hover:bg-s3 text-mut hover:text-on"
                }`}
              >
                {chip.label}
              </button>
            );
          })}
        </div>

        {hallError && hotVideos.length === 0 && discoverVideos.length === 0 ? (
          <div className="rounded-2xl bg-s1 border border-line p-6 text-center my-4 a-rise">
            <div className="text-[14.5px] font-bold text-on">内容加载失败</div>
            <div className="text-[11.5px] text-mut mt-1.5 leading-relaxed">{hallError}</div>
            <button
              type="button"
              onClick={() => { void initHall(true); }}
              className="mt-4 inline-flex items-center gap-1.5 px-5 h-9 rounded-full bg-primary text-on-primary text-[12.5px] font-bold pressable"
            >
              <IRefresh size={13} />
              <span>重试</span>
            </button>
          </div>
        ) : (
          <>
            {/* 3. 今日热播 */}
            <section className="mb-6">
              <div className="flex items-center justify-between mb-3 px-0.5">
                <button
                  type="button"
                  onClick={() => push({ kind: "ranks" })}
                  className="flex items-center gap-1 text-[19px] font-bold tracking-[-0.02em] text-on group pressable"
                >
                  <span>今日热播</span>
                  <IChevR size={16} className="text-mut group-hover:text-primary transition-colors" />
                </button>

                <button
                  type="button"
                  onClick={() => push({ kind: "ranks" })}
                  className="text-[12px] font-medium text-mut hover:text-primary transition-colors pressable"
                >
                  完整榜单
                </button>
              </div>

              <div className="scroll-x -mx-4 px-4 scroll-pl-4 flex gap-3 pb-1 snap-x">
                {hotVideos.length > 0 ? (
                  hotVideos.map((v, i) => (
                    <RowCard
                      key={v.id}
                      v={v}
                      rank={i + 1}
                      onOpen={() => openFeedAt(hotVideos.map((x) => x.id), i, "今日热播")}
                    />
                  ))
                ) : hallLoading ? (
                  Array.from({ length: 4 }).map((_, i) => <SkeletonRowCard key={i} />)
                ) : (
                  <div className="w-full py-5 px-3 rounded-xl bg-s1 border border-line flex items-center justify-between text-[12px] text-mut">
                    <span>热播数据暂未就绪</span>
                    <button
                      type="button"
                      onClick={() => { void initHall(true); }}
                      className="text-primary font-semibold pressable"
                    >
                      重试
                    </button>
                  </div>
                )}
              </div>
            </section>

            {/* 4. 猜你喜欢 / 分类探索（对齐网格） */}
            <section className="border-t border-line pt-5">
              <div className="flex items-center justify-between mb-3 px-0.5">
                <div className="flex items-center gap-1.5">
                  <IStarsF size={16} className="text-primary" />
                  <span className="text-[19px] font-bold tracking-[-0.02em] text-on">
                    {activeCategory === "all"
                      ? "猜你喜欢"
                      : CATEGORY_CHIPS.find((c) => c.id === activeCategory)?.label || "短剧精选"}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={handleShuffleDiscover}
                  disabled={refreshing || categoryLoading}
                  className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[11px] font-semibold bg-s2 hover:bg-s3 text-primary border border-line transition-all pressable disabled:opacity-60"
                >
                  <IRefresh size={12} className={refreshing ? "animate-spin" : ""} />
                  <span>换一批</span>
                </button>
              </div>

              {categoryLoading || (hallLoading && discoverVideos.length === 0) ? (
                <div className={skeletonGridCls}>
                  {Array.from({ length: 6 }).map((_, i) => (
                    <SkeletonWaterfallCard key={i} />
                  ))}
                </div>
              ) : discoverVideos.length > 0 ? (
                <Masonry
                  videos={discoverVideos}
                  wide={wide}
                  onOpen={(v) => {
                    const idx = discoverVideos.findIndex((x) => x.id === v.id);
                    openFeedAt(
                      discoverVideos.map((x) => x.id),
                      idx >= 0 ? idx : 0,
                      activeCategory === "all" ? "猜你喜欢" : "精选短剧",
                    );
                  }}
                />
              ) : (
                <div className="rounded-2xl bg-s1 border border-line p-6 text-center my-2">
                  <div className="text-[13px] font-semibold text-on">暂未获取到更多短剧</div>
                  <button
                    type="button"
                    onClick={() => { void handleShuffleDiscover(); }}
                    className="mt-3 inline-flex items-center gap-1.5 px-4 h-8 rounded-full bg-primary text-on-primary text-[12px] font-semibold pressable"
                  >
                    <IRefresh size={12} />
                    <span>重试</span>
                  </button>
                </div>
              )}

              {loadingDiscover && discoverVideos.length > 0 && (
                <div className="py-6 flex items-center justify-center">
                  <div className="w-6 h-6 spinner" />
                </div>
              )}
              {!loadingDiscover && discoverMoreErr && discoverVideos.length > 0 && (
                <div className="py-5 flex justify-center">
                  <button
                    type="button"
                    onClick={() => { void handleLoadMoreDiscover(); }}
                    className="px-4 h-8 rounded-full bg-s2 border border-line text-[11.5px] font-semibold text-primary pressable"
                  >
                    加载更多失败，点击重试
                  </button>
                </div>
              )}
              {!loadingDiscover && !discoverMoreErr && !discoverHasMore && discoverVideos.length > 0 && (
                <div className="py-6 text-center text-[11px] text-dim">— 已经到底啦 —</div>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
