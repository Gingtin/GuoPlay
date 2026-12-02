import { useCallback, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import Feed from "../components/Feed";
import { fetchFeedPage, getActiveLineKey } from "../queries";
import type { VideoCard } from "../types";
import { useStore } from "../store";
import { IRefresh, Logo } from "../icons";

/** 首页沉浸全屏刷剧视图 */
export default function HomeFeedView({ active, bottomInset }: { active: boolean; bottomInset: number }) {
  const { setHomeMode, toast, lineBase, sourceEpoch, fs, clean, controlsLocked } = useStore(
    useShallow((s) => ({
      setHomeMode: s.setHomeMode,
      toast: s.toast,
      lineBase: s.lineBase,
      sourceEpoch: s.sourceEpoch,
      fs: s.fs,
      clean: s.clean,
      controlsLocked: s.controlsLocked,
    })),
  );
  const lineKey = lineBase || getActiveLineKey();
  const loadKey = `${sourceEpoch}|${lineBase}`;

  const [feedItems, setFeedItems] = useState<VideoCard[]>([]);
  const [feedPage, setFeedPage] = useState(1);
  const [feedLoading, setFeedLoading] = useState(false);
  const [feedDone, setFeedDone] = useState(false);
  const [feedErr, setFeedErr] = useState<string | null>(null);
  const [feedRefreshing, setFeedRefreshing] = useState(false);
  const [feedBatchKey, setFeedBatchKey] = useState(0);
  const lastLoadKeyRef = useRef<string | null>(null);
  const loadKeyRef = useRef(loadKey);
  loadKeyRef.current = loadKey;
  const loadingRef = useRef(false);
  const reqSeqRef = useRef(0);

  const loadFeedPage = useCallback(async (p: number, reset = false, force = false): Promise<boolean> => {
    if (loadingRef.current && !reset) return false;
    loadingRef.current = true;
    setFeedLoading(true);
    setFeedErr(null);
    const reqId = ++reqSeqRef.current;
    const startKey = loadKeyRef.current;
    try {
      const res = await fetchFeedPage(p, 10, { force, lineKey });
      if (reqId !== reqSeqRef.current || loadKeyRef.current !== startKey) return false;
      const list = res?.items || [];
      setFeedItems((prev) => {
        if (reset) return list;
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...list.filter((x) => !seen.has(x.id))];
      });
      setFeedPage(p);
      setFeedDone(!list.length || (!!res?.pagination && p >= res.pagination.pages));
      if (reset && !list.length) {
        setFeedErr("暂未获取到短剧内容");
        return false;
      }
      return true;
    } catch (e) {
      if (reqId === reqSeqRef.current && loadKeyRef.current === startKey) {
        setFeedErr((e as Error)?.message || "短剧加载失败，请检查网络或切换线路");
      }
      return false;
    } finally {
      if (reqId === reqSeqRef.current && loadKeyRef.current === startKey) {
        loadingRef.current = false;
        setFeedLoading(false);
      }
    }
  }, [lineKey]);

  // 沉浸流首屏加载及切源/切线刷新（随机起播页码，丢弃旧回调）
  useEffect(() => {
    if (lastLoadKeyRef.current === loadKey) return;
    const isInitial = lastLoadKeyRef.current === null;
    lastLoadKeyRef.current = loadKey;
    const randomPage = Math.floor(Math.random() * 30) + 1;
    if (!isInitial) {
      setFeedItems([]);
      setFeedDone(false);
      setFeedBatchKey((k) => k + 1);
    }
    void loadFeedPage(randomPage, true, !isInitial);
  }, [loadKey, loadFeedPage]);

  // 沉浸流换一批
  const handleShuffleFeed = useCallback(async () => {
    if (feedRefreshing) return;
    setFeedRefreshing(true);
    try {
      const randomPage = Math.floor(Math.random() * 60) + 1;
      const ok = await loadFeedPage(randomPage, true, true);
      if (ok) {
        setFeedBatchKey((k) => k + 1);
        toast("已为您换了一批短剧", "ok");
      } else {
        toast("暂未获取到新短剧，请重试", "info");
      }
    } finally {
      setFeedRefreshing(false);
    }
  }, [feedRefreshing, loadFeedPage, toast]);

  const feedIds = feedItems.map((v) => v.id);

  return (
    <div className="absolute inset-0 bg-black">
      {feedIds.length ? (
        <Feed
          key={feedBatchKey}
          videoIds={feedIds}
          mode="home"
          active={active}
          bottomInset={bottomInset}
          onNearEnd={() => {
            if (!feedLoading && !feedDone) void loadFeedPage(feedPage + 1);
          }}
        />
      ) : feedErr && !feedLoading ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black px-6 text-center gap-3">
          <Logo size={42} className="opacity-80" />
          <div className="text-[14px] font-semibold text-white">短剧列表加载失败</div>
          <div className="text-[12px] text-white/60 max-w-[260px] leading-relaxed">{feedErr}</div>
          <div className="flex items-center gap-2.5 mt-1">
            <button
              type="button"
              onClick={() => {
                const retryPage = Math.floor(Math.random() * 30) + 1;
                void loadFeedPage(retryPage, true, true);
              }}
              className="inline-flex items-center gap-1.5 px-4 h-9 rounded-full bg-primary text-on-primary text-[12.5px] font-bold pressable"
            >
              <IRefresh size={13} />
              <span>重试</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setHomeMode("hall");
              }}
              className="px-4 h-9 rounded-full bg-white/10 border border-white/15 text-white text-[12.5px] font-semibold pressable"
            >
              回到选剧
            </button>
          </div>
        </div>
      ) : (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black gap-3">
          <Logo size={42} className="animate-pulse opacity-80" />
          <div className="text-[12px] text-white/60 tracking-wider">正在加载短剧...</div>
        </div>
      )}

      {/* 极简顶部悬浮条：避让右侧 Feed 控件（静音/锁屏/搜索），且在全屏/清屏/锁屏时自动隐藏 */}
      {!fs && !clean && !controlsLocked && (
        <div
          className="absolute inset-x-0 z-30 flex items-center pl-3 pointer-events-none"
          style={{ top: "calc(var(--sat, 0px) + 6px)", paddingRight: 148 }}
        >
          <div className="inline-flex items-center gap-1.5 min-w-0 pointer-events-auto">
            <div className="hidden sm:inline-flex items-center gap-1.5 px-2.5 h-9 rounded-full text-[12px] font-bold bg-black/50 backdrop-blur-md text-white border border-white/12 shrink-0">
              <Logo size={16} />
              <span>果果</span>
            </div>

            <div
              role="tablist"
              aria-label="首页模式"
              className="inline-flex items-center p-0.5 h-9 rounded-full bg-black/55 backdrop-blur-md border border-white/15 shrink-0"
            >
              <button
                type="button"
                role="tab"
                aria-selected={false}
                onClick={() => {
                  setHomeMode("hall");
                  toast("已切换为选剧大厅", "ok");
                }}
                className="px-3 h-8 rounded-full text-[11.5px] font-semibold text-white/75 hover:text-white transition-colors pressable whitespace-nowrap"
              >
                选剧
              </button>
              <button
                type="button"
                role="tab"
                aria-selected
                className="px-3 h-8 rounded-full text-[11.5px] font-bold bg-primary text-on-primary shadow-xs whitespace-nowrap"
              >
                刷剧
              </button>
            </div>

            <button
              type="button"
              onClick={handleShuffleFeed}
              disabled={feedRefreshing}
              className="inline-flex items-center gap-1 px-2.5 h-9 rounded-full text-[11.5px] font-semibold bg-black/50 backdrop-blur-md text-amber border border-white/12 hover:bg-black/70 transition-all pressable disabled:opacity-60 shrink-0 whitespace-nowrap"
              title="换一批新短剧"
            >
              <IRefresh size={13} className={feedRefreshing ? "animate-spin" : ""} />
              <span>换一批</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
