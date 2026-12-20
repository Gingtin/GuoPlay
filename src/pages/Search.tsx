import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, isMobile } from "../api";
import { fetchRanks, getActiveLineKey } from "../queries";
import type { RankItem, VideoCard } from "../types";
import { useStore } from "../store";
import { pushBackHandler } from "../back";
import { Masonry, RankRow, SkeletonWaterfallCard } from "../components/cards";
import { Empty, SegmentedControl } from "../components/ui";
import { IBack, IClose, IFireF, IRefresh, ISearch, ITrophy } from "../icons";

const HOT_TAGS = ["都市", "逆袭", "古风", "系统", "后宫", "校园", "仙侠", "职场", "大男主", "御姐", "脑洞", "奇幻"];

export default function Search({ active, wide }: { active: boolean; wide: boolean }) {
  const { push, searchHist, addSearch, clearSearchHist, getProgress, sourceProfileReady, sourceConfigured, lineBase, sourceEpoch } = useStore(
    useShallow((s) => ({
      push: s.push,
      searchHist: s.searchHist,
      addSearch: s.addSearch,
      clearSearchHist: s.clearSearchHist,
      getProgress: s.getProgress,
      sourceProfileReady: s.sourceProfileReady,
      sourceConfigured: s.sourceConfigured,
      lineBase: s.lineBase,
      sourceEpoch: s.sourceEpoch,
    })),
  );
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [items, setItems] = useState<VideoCard[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const reqSeqRef = useRef(0);
  const scopeKey = `${sourceEpoch}|${lineBase}`;
  const prevScopeRef = useRef(scopeKey);

  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    reqSeqRef.current += 1;
    busy.current = false;
    setLoading(false);
    setErr(null);
    setSubmitted("");
    setItems([]);
    setPage(0);
    setPages(1);
  }, [scopeKey]);

  useEffect(() => {
    if (active && !isMobile) inputRef.current?.focus();
  }, [active]);

  useEffect(() => {
    const onFocusReq = () => {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    };
    window.addEventListener("guoplay:focus-search", onFocusReq);
    return () => window.removeEventListener("guoplay:focus-search", onFocusReq);
  }, []);

  useEffect(() => {
    if (!active || !submitted) return undefined;
    return pushBackHandler(() => {
      reqSeqRef.current += 1;
      busy.current = false;
      setLoading(false);
      setSubmitted("");
      setItems([]);
      setErr(null);
      return true;
    });
  }, [active, submitted]);

  const run = async (keyword: string, p: number) => {
    if (!sourceConfigured) return;
    if (p > 1 && busy.current) return;
    if (p > pages && p > 1) return;
    const seq = ++reqSeqRef.current;
    busy.current = true;
    setErr(null);
    setLoading(true);
    try {
      const res = await api.search(keyword, p, 20);
      if (seq !== reqSeqRef.current) return;
      setItems((prev) => {
        const base = p === 1 ? [] : prev;
        const seen = new Set(base.map((x) => x.id));
        return [...base, ...(res?.items || []).filter((x) => !seen.has(x.id))];
      });
      setPage(p);
      setPages(res?.pagination?.pages || 1);
      setErr(null);
    } catch (e) {
      if (seq === reqSeqRef.current) {
        setErr((e as Error).message || "搜索失败");
      }
    } finally {
      if (seq === reqSeqRef.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  };

  const submit = (keyword: string) => {
    const k = keyword.trim();
    if (!k) return;
    if (!sourceConfigured) { push({ kind: "settings" }); return; }
    setSubmitted(k);
    addSearch(k);
    setPage(0);
    setItems([]);
    setPages(1);
    void run(k, 1);
  };

  const querying = submitted.length > 0;

  if (sourceProfileReady && !sourceConfigured) {
    return (
      <div className="absolute inset-0 bg-bg flex items-center justify-center">
        <Empty
          icon={<ISearch size={24} />}
          title="尚未导入数据源"
          sub="导入外部配置后即可搜索片库与查看热榜"
          action="去导入"
          onAction={() => push({ kind: "settings" })}
        />
      </div>
    );
  }

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      {/* 搜索栏 */}
      <div className="shrink-0 apple-glass-chrome border-b border-line px-4 pb-3" style={{ paddingTop: "calc(var(--sat, 0px) + 10px)" }}>
        <div className="max-w-4xl mx-auto w-full">
          <h1 className="text-[28px] font-bold tracking-[-0.025em] text-on leading-tight mb-2.5">搜索</h1>
          <div className="flex items-center gap-2.5 w-full">
            <form className="flex-1 flex items-center gap-2.5 h-10 rounded-[11px] bg-s2 px-3 focus-within:ring-2 focus-within:ring-primary/40 transition-shadow"
              onSubmit={(e) => { e.preventDefault(); submit(q); }}>
              <ISearch size={16} className="text-mut shrink-0" />
              <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索短剧、作者、题材…"
                className="flex-1 min-w-0 bg-transparent text-[13.5px] text-on placeholder-dim outline-none" />
              {q && <button type="button" onClick={() => { reqSeqRef.current += 1; busy.current = false; setLoading(false); setErr(null); setQ(""); setSubmitted(""); setItems([]); inputRef.current?.focus(); }} aria-label="清空输入" className="w-6 h-6 rounded-full bg-s3 flex items-center justify-center text-mut hover:text-on pressable"><IClose size={11} /></button>}
            </form>
            <button onClick={() => push({ kind: "ranks" })} aria-label="排行榜"
              className="h-10 px-3.5 rounded-[11px] flex items-center gap-1.5 bg-s2 hover:bg-s3 text-[12px] font-semibold text-on pressable shrink-0 transition-colors">
              <ITrophy size={15} className="text-primary" />
              <span>热榜</span>
            </button>
          </div>
        </div>
      </div>

      <div className="flex-1 scroll-y px-4 pt-4 pb-24 max-w-4xl mx-auto w-full">
        {!querying ? (
          <>
            {searchHist.length > 0 && (
              <div className="mb-5 a-rise">
                <div className="flex items-center justify-between">
                  <span className="text-[13.5px] font-bold text-on">搜索历史</span>
                  <button onClick={clearSearchHist} className="text-[11.5px] text-dim hover:text-danger pressable">清空</button>
                </div>
                <div className="flex flex-wrap gap-2 mt-2.5">
                  {searchHist.map((h) => (
                    <button key={h} onClick={() => { setQ(h); submit(h); }} className="px-3.5 h-8 rounded-full bg-s1 border border-line text-[12px] text-on hover:border-primary pressable transition-colors">{h}</button>
                  ))}
                </div>
              </div>
            )}

            <div className="rounded-xl bg-s1 border border-line p-4 a-rise">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-[14px] font-bold text-on"><IFireF size={15} className="text-primary" />热门题材</span>
                <button onClick={() => push({ kind: "ranks" })} className="text-[11.5px] text-primary font-semibold pressable">完整榜单 ›</button>
              </div>
              <div className="flex flex-wrap gap-2 mt-3">
                {HOT_TAGS.map((t) => (
                  <button key={t} onClick={() => { setQ(t); submit(t); }}
                    className="px-3.5 h-8 rounded-full bg-s2 border border-line text-[12px] text-on hover:border-primary pressable transition-colors">{t}</button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between mt-6 mb-2">
              <span className="text-[13.5px] font-bold text-on">随机探索</span>
              <button onClick={() => {
                const pick = HOT_TAGS[Math.floor(Math.random() * HOT_TAGS.length)];
                setQ(pick);
                submit(pick);
              }}
                className="flex items-center gap-1.5 px-3 h-7 rounded-full bg-s2 border border-line text-[11.5px] text-mut hover:text-primary hover:border-primary pressable transition-colors"><IRefresh size={12} />换一个词</button>
            </div>
            <p className="text-[12px] text-dim leading-relaxed">
              输入关键词后按回车搜索，也可以点击上方题材标签直接查看片单。
            </p>
          </>
        ) : (
          <>
            <div className="text-[12px] text-mut mb-3">「{submitted}」共 <span className="text-primary font-bold tabular-nums">{items.length}</span> 条结果</div>
            {items.length ? (
              <>
                <Masonry
                  videos={items}
                  wide={wide}
                  onOpen={(v) => {
                    const p = getProgress(v.id);
                    push({
                      kind: "feed",
                      videoIds: items.map((x) => x.id),
                      index: items.findIndex((x) => x.id === v.id),
                      title: `搜索 · ${submitted}`,
                      startEp: p?.ep,
                      startTime: p?.t,
                    });
                  }}
                />
                <div className="flex justify-center py-4">
                  {loading ? <div className="w-6 h-6 spinner" />
                    : page < pages ? (
                      <button onClick={() => void run(submitted, page + 1)} className="px-5 h-9 rounded-full bg-s2 border border-line hover:border-primary text-[12px] font-semibold text-on pressable transition-colors">加载更多</button>
                    ) : <span className="text-[10.5px] text-dim">— 已经到底啦 —</span>}
                </div>
              </>
            ) : loading ? (
              <div className={`grid ${wide ? "grid-cols-3 xl:grid-cols-4" : "grid-cols-2"} gap-3`}>
                {Array.from({ length: wide ? 8 : 6 }).map((_, i) => <SkeletonWaterfallCard key={i} />)}
              </div>
            ) : err ? (
              <Empty icon={<ISearch size={26} />} title="搜索失败" sub={err}
                action="重试" onAction={() => void run(submitted, 1)} />
            ) : (
              <Empty icon={<ISearch size={26} />} title="没有找到相关内容" sub="换个关键词试试，比如「都市」「逆袭」"
                action="看看热榜" onAction={() => push({ kind: "ranks" })} />
            )}
          </>
        )}
      </div>
    </div>
  );
}

/* ================= 排行榜 ================= */
const RANK_TABS = [
  { k: "hot", label: "热播榜", desc: "按热力指数排序" },
  { k: "recommend", label: "推荐榜", desc: "按推荐值排序" },
  { k: "potential", label: "潜力榜", desc: "按潜力值排序" },
] as const;

export function RankPage({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { push, toast, getProgress, lineBase, sourceConfigured, sourceEpoch } = useStore(
    useShallow((s) => ({
      push: s.push,
      toast: s.toast,
      getProgress: s.getProgress,
      lineBase: s.lineBase,
      sourceConfigured: s.sourceConfigured,
      sourceEpoch: s.sourceEpoch,
    })),
  );
  const [tab, setTab] = useState<"hot" | "recommend" | "potential">("hot");
  const [items, setItems] = useState<RankItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [rankErr, setRankErr] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const lineKey = lineBase || getActiveLineKey();

  useEffect(() => {
    if (!sourceConfigured) {
      setItems([]);
      setLoading(false);
      return undefined;
    }
    let alive = true;
    setItems([]);
    setRankErr(null);
    setLoading(true);
    fetchRanks(tab, lineKey)
      .then((data) => { if (alive) setItems(data); })
      .catch((e) => {
        if (alive) {
          const msg = (e as Error).message || "榜单加载失败";
          setItems([]);
          setRankErr(msg);
          toast(msg, "info");
        }
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tab, toast, lineKey, sourceEpoch, sourceConfigured, retryTick]);

  const max = Math.max(1, ...items.map((x) => x.metric_value || 0));
  const meta = RANK_TABS.find((t) => t.k === tab)!;

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-canvas border-b border-line" style={{ paddingTop: "calc(var(--sat, 0px) + 10px)" }}>
        <div className="px-3 pb-3.5 max-w-3xl mx-auto w-full">
          <div className="flex items-center gap-2.5">
            <button onClick={onBack} aria-label="返回" className="w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable transition-colors"><IBack size={20} /></button>
            <span className="w-9 h-9 rounded-xl bg-s2 border border-line text-primary flex items-center justify-center shrink-0"><ITrophy size={18} /></span>
            <div className="flex-1 min-w-0">
              <div className="text-[18px] font-bold tracking-wide text-on leading-tight">内容热榜</div>
              <div className="text-[11px] text-mut mt-0.5">{meta.desc} · 每 10 分钟更新</div>
            </div>
          </div>
          <SegmentedControl
            className="mt-3"
            ariaLabel="榜单分类"
            value={tab}
            onChange={(v) => setTab(v)}
            options={RANK_TABS.map((t) => ({ value: t.k, label: t.label }))}
          />
        </div>
      </div>

      <div className="flex-1 scroll-y px-4 pt-3.5 pb-8 max-w-3xl mx-auto w-full">
        {!sourceConfigured ? (
          <Empty icon={<ITrophy size={26} />} title="尚未导入数据源" sub="导入外部配置后即可查看排行榜" action="去导入" onAction={() => push({ kind: "settings" })} />
        ) : loading ? (
          <div className="space-y-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-[92px] rounded-xl bg-s1 border border-line animate-pulse" />
            ))}
          </div>
        ) : items.length ? (
          items.map((it) => (
            <RankRow key={`${it.video_id}-${it.rank}`} item={it} metricMax={max}
              onOpen={() => {
                const p = getProgress(it.video_id);
                push({
                  kind: "feed",
                  videoIds: items.map((x) => x.video_id),
                  index: items.findIndex((x) => x.video_id === it.video_id),
                  title: "内容热榜",
                  startEp: p?.ep,
                  startTime: p?.t,
                });
              }} />
          ))
        ) : rankErr ? (
          <Empty icon={<ITrophy size={26} />} title="榜单加载失败" sub={rankErr} action="重试" onAction={() => setRetryTick((n) => n + 1)} />
        ) : (
          <Empty icon={<ITrophy size={26} />} title="榜单暂时为空" sub="稍后再来看看，或者去首页刷刷推荐" />
        )}
        {wide && <div className="h-2" />}
      </div>
    </div>
  );
}
