import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../api";
import { fetchRanks, getActiveLineKey } from "../queries";
import type { RankItem, VideoCard } from "../types";
import { useStore } from "../store";
import { pushBackHandler } from "../back";
import { Masonry, RankRow } from "../components/cards";
import { Empty } from "../components/ui";
import { IBack, IClose, IFireF, IRefresh, ISearch, ITrophy } from "../icons";

const HOT_TAGS = ["都市", "逆袭", "古风", "系统", "后宫", "校园", "仙侠", "职场", "大男主", "御姐", "脑洞", "奇幻"];

export default function Search({ active, wide }: { active: boolean; wide: boolean }) {
  const { push, searchHist, addSearch, clearSearchHist, getProgress, sourceConfigured } = useStore(
    useShallow((s) => ({
      push: s.push,
      searchHist: s.searchHist,
      addSearch: s.addSearch,
      clearSearchHist: s.clearSearchHist,
      getProgress: s.getProgress,
      sourceConfigured: s.sourceConfigured,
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

  useEffect(() => {
    if (active && !/Android/i.test(navigator.userAgent)) inputRef.current?.focus();
  }, [active]);

  useEffect(() => {
    if (!active || !submitted) return undefined;
    return pushBackHandler(() => {
      setSubmitted("");
      setItems([]);
      setErr(null);
      return true;
    });
  }, [active, submitted]);

  const run = async (keyword: string, p: number) => {
    if (!sourceConfigured || busy.current) return;
    if (p > pages && p > 1) return;
    busy.current = true;
    setLoading(true);
    try {
      const res = await api.search(keyword, p, 20);
      setItems((prev) => {
        const base = p === 1 ? [] : prev;
        const seen = new Set(base.map((x) => x.id));
        return [...base, ...(res?.items || []).filter((x) => !seen.has(x.id))];
      });
      setPage(p);
      setPages(res?.pagination?.pages || 1);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message || "搜索失败");
    } finally {
      busy.current = false;
      setLoading(false);
    }
  };

  const submit = (keyword: string) => {
    const k = keyword.trim();
    if (!k) return;
    if (!sourceConfigured) { push({ kind: "settings" }); return; }
    setSubmitted(k);
    addSearch(k);
    setItems([]);
    setPages(1);
    void run(k, 1);
  };

  const querying = submitted.length > 0;

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      {/* 搜索栏 */}
      <div className="shrink-0 px-4 pb-3 flex items-center gap-2.5 max-w-3xl mx-auto w-full" style={{ paddingTop: "calc(var(--sat, 0px) + 12px)" }}>
        <form className="flex-1 flex items-center gap-2 h-11 rounded-(--r-ctl) bg-s1 border border-line px-3.5 focus-within:border-primary transition-colors"
          onSubmit={(e) => { e.preventDefault(); submit(q); }}>
          <ISearch size={17} className="text-mut shrink-0" />
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索短剧、作者、题材…"
            className="flex-1 min-w-0 bg-transparent text-[13.5px] text-on placeholder-dim outline-none" />
          {q && <button type="button" onClick={() => { setQ(""); setSubmitted(""); setItems([]); }} aria-label="清空输入" className="w-5 h-5 rounded-full bg-s3 flex items-center justify-center text-mut pressable"><IClose size={11} /></button>}
        </form>
        <button onClick={() => push({ kind: "ranks" })} aria-label="排行榜"
          className="w-11 h-11 rounded-(--r-sm) flex items-center justify-center bg-primary text-on-primary pressable elev-2">
          <ITrophy size={19} />
        </button>
      </div>

      <div className="flex-1 scroll-y px-4 pb-24 max-w-3xl mx-auto w-full">
        {!querying ? (
          <>
            {searchHist.length > 0 && (
              <div className="mt-1 a-rise">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-bold text-on">搜索历史</span>
                  <button onClick={clearSearchHist} className="text-[11px] text-dim hover:text-danger pressable">清空</button>
                </div>
                <div className="flex flex-wrap gap-2 mt-2.5">
                  {searchHist.map((h) => (
                    <button key={h} onClick={() => { setQ(h); submit(h); }} className="px-3.5 h-8 rounded-(--r-ctl) bg-s1 border border-line text-[12px] text-on hover:border-primary pressable">{h}</button>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-5 rounded-(--r-md) bg-s1 border border-line p-3.5 a-rise">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-[13px] font-semibold text-on"><IFireF size={15} className="text-primary" />热门题材</span>
                <button onClick={() => push({ kind: "ranks" })} className="text-[11px] text-primary font-semibold pressable">完整榜单 ›</button>
              </div>
              <div className="flex flex-wrap gap-2 mt-3">
                {HOT_TAGS.map((t) => (
                  <button key={t} onClick={() => { setQ(t); submit(t); }}
                    className="px-3 h-7 rounded-(--r-ctl) bg-s2 border border-line text-[12px] text-on hover:border-primary pressable">{t}</button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between mt-6 mb-2.5">
              <span className="text-[13px] font-bold text-on">随机探索</span>
              <button onClick={() => {
                const pick = HOT_TAGS[Math.floor(Math.random() * HOT_TAGS.length)];
                setQ(pick);
                submit(pick);
              }}
                className="flex items-center gap-1 text-[11.5px] text-mut hover:text-primary pressable"><IRefresh size={13} />换一个词</button>
            </div>
            <p className="text-[11.5px] text-dim leading-relaxed">
              输入关键词后按回车搜索，也可以点上面的题材直接看片单。
            </p>
          </>
        ) : (
          <>
            <div className="text-[11.5px] text-mut mt-1 mb-2.5">「{submitted}」共 <span className="text-primary font-bold">{items.length}</span> 条结果</div>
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
                      <button onClick={() => void run(submitted, page + 1)} className="px-5 h-9 rounded-(--r-ctl) bg-s2 border border-line text-[12px] text-on pressable">加载更多</button>
                    ) : <span className="text-[10.5px] text-dim">— 已经到底啦 —</span>}
                </div>
              </>
            ) : loading ? (
              <div className="flex justify-center py-12"><div className="w-8 h-8 spinner" /></div>
            ) : (
              <Empty icon={<ISearch size={26} />} title={err || "没有找到相关内容"} sub="换个关键词试试，比如「都市」「逆袭」"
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
  const { push, toast, getProgress, lineBase, sourceConfigured } = useStore(
    useShallow((s) => ({
      push: s.push,
      toast: s.toast,
      getProgress: s.getProgress,
      lineBase: s.lineBase,
      sourceConfigured: s.sourceConfigured,
    })),
  );
  const [tab, setTab] = useState<"hot" | "recommend" | "potential">("hot");
  const [items, setItems] = useState<RankItem[]>([]);
  const [loading, setLoading] = useState(true);
  const lineKey = lineBase || getActiveLineKey();

  useEffect(() => {
    if (!sourceConfigured) {
      setItems([]);
      setLoading(false);
      return undefined;
    }
    let alive = true;
    setLoading(true);
    fetchRanks(tab, lineKey)
      .then((data) => { if (alive) setItems(data); })
      .catch((e) => { if (alive) { setItems([]); toast((e as Error).message || "榜单加载失败", "info"); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tab, toast, lineKey, sourceConfigured]);

  const max = Math.max(1, ...items.map((x) => x.metric_value || 0));
  const meta = RANK_TABS.find((t) => t.k === tab)!;

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 relative overflow-hidden bg-s1 border-b border-line" style={{ paddingTop: "calc(var(--sat, 0px) + 10px)" }}>
        <div className="absolute inset-0 pointer-events-none" style={{ background: "radial-gradient(90% 120% at 100% 0%, var(--p-pc) 0%, transparent 60%)", opacity: 0.28 }} />
        <div className="relative px-3 pb-4 max-w-2xl mx-auto w-full">
          <button onClick={onBack} aria-label="返回" className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></button>
          <div className="px-2 mt-1 flex items-end justify-between">
            <div>
              <div className="flex items-center gap-2">
                <span className="w-9 h-9 rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center"><ITrophy size={20} /></span>
                <span className="text-[22px] font-bold tracking-wide text-on">内容热榜</span>
              </div>
              <div className="text-[11px] text-mut mt-1">{meta.desc} · 每 10 分钟更新</div>
            </div>
          </div>
          <div className="flex bg-s2 border border-line rounded-(--r-ctl) p-1 mt-3">
            {RANK_TABS.map((t) => (
              <button key={t.k} onClick={() => setTab(t.k)}
                className={`flex-1 h-8 rounded-(--r-ctl) text-[12px] font-semibold transition-all ${
                  tab === t.k ? "bg-primary text-on-primary shadow-xs" : "text-mut hover:text-on"
                }`}>{t.label}</button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex-1 scroll-y px-3.5 pt-3 pb-8 max-w-2xl mx-auto w-full">
        {!sourceConfigured ? (
          <Empty icon={<ITrophy size={26} />} title="尚未导入数据源" sub="导入外部配置后即可查看排行榜" action="去导入" onAction={() => push({ kind: "settings" })} />
        ) : loading ? (
          <div className="flex justify-center py-12"><div className="w-8 h-8 spinner" /></div>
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
        ) : (
          <Empty icon={<ITrophy size={26} />} title="榜单暂时为空" sub="稍后再来看看，或者去首页刷刷推荐" />
        )}
        {wide && <div className="h-2" />}
      </div>
    </div>
  );
}
