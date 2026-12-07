import { useCallback, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, fmt } from "../api";
import { getActiveLineKey } from "../queries";
import { rememberPostHot } from "../schemas";
import type { Post, VideoCard } from "../types";
import { useStore } from "../store";
import { Masonry, RowCard, SkeletonRowCard, SkeletonWaterfallCard } from "../components/cards";
import { Empty, Img } from "../components/ui";
import { IBack, IChevR, IGrid, ITrophy } from "../icons";

export const CHANNELS = [
  { cate: "ai-duanju", name: "AI成人短剧", desc: "高能反转 · 一口气看完" },
  { cate: "ai-manju", name: "AI成人漫剧", desc: "国创漫剧 · 每周更新" },
  { cate: "ai-huanlian", name: "AI换脸", desc: "换脸演绎 · 全新剧情" },
  { cate: "ai-mogai", name: "AI魔改", desc: "魔改名场面 · 脑洞大开" },
] as const;

/* ================= 分类总览 ================= */
export default function Category({ wide, active }: { wide: boolean; active: boolean }) {
  const { push, getProgress, lineBase, sourceProfileReady, sourceConfigured, restPoolAvailable, sourceEpoch, activeSpaceId } = useStore(
    useShallow((s) => ({ push: s.push, getProgress: s.getProgress, lineBase: s.lineBase, sourceProfileReady: s.sourceProfileReady, sourceConfigured: s.sourceConfigured, restPoolAvailable: s.restPoolAvailable, sourceEpoch: s.sourceEpoch, activeSpaceId: s.activeSpaceId })),
  );
  const lineKey = lineBase || getActiveLineKey();
  const [rows, setRows] = useState<Record<string, VideoCard[]>>({});
  const [posts, setPosts] = useState<Post[]>([]);
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const mounted = useRef(false);
  const started = useRef(false);
  const pending = useRef(new Set<string>());
  const scopeKey = `${sourceEpoch}|${lineKey}`;
  const epochRef = useRef(scopeKey);
  const prevEpochRef = useRef(scopeKey);
  epochRef.current = scopeKey;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadPreview = useCallback(async (key: string) => {
    if (pending.current.has(key)) return;
    const startEpoch = epochRef.current;
    pending.current.add(key);
    setLoading(m => ({ ...m, [key]: true }));
    setErrors(m => ({ ...m, [key]: "" }));
    try {
      if (key === "posts") {
        const result = await api.posts(1, 8);
        if (mounted.current && epochRef.current === startEpoch) setPosts(result?.items || []);
      } else {
        const result = await api.category(key, 1, 8);
        if (mounted.current && epochRef.current === startEpoch) setRows(m => ({ ...m, [key]: result?.items || [] }));
      }
    } catch (error) {
      if (mounted.current && epochRef.current === startEpoch) setErrors(m => ({ ...m, [key]: (error as Error).message || "加载失败" }));
    } finally {
      if (epochRef.current === startEpoch) {
        pending.current.delete(key);
        if (mounted.current) setLoading(m => ({ ...m, [key]: false }));
      }
    }
  }, []);

  useEffect(() => {
    if (prevEpochRef.current === scopeKey) return;
    prevEpochRef.current = scopeKey;
    started.current = false;
    pending.current.clear();
    setRows({});
    setPosts([]);
    setLoading({});
    setErrors({});
  }, [scopeKey]);

  useEffect(() => {
    // 首次打开分类、切线或数据源重新导入后才加载，避免启动时后台频道请求/封面与首页视频竞争网络。
    if (!active || !sourceConfigured || started.current) return;
    started.current = true;
    CHANNELS.forEach(c => { void loadPreview(c.cate); });
    if (restPoolAvailable) void loadPreview("posts");
  }, [active, loadPreview, restPoolAvailable, sourceConfigured, scopeKey]);

  if (sourceProfileReady && !sourceConfigured) {
    return (
      <div className="absolute inset-0 bg-bg flex items-center justify-center">
        <Empty
          icon={<IGrid size={24} />}
          title="尚未导入数据源"
          sub="导入外部配置后即可浏览分类频道与片库"
          action="去导入"
          onAction={() => push({ kind: "settings" })}
        />
      </div>
    );
  }

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-canvas border-b border-line px-4 pb-3" style={{ paddingTop: "calc(var(--sat, 0px) + 12px)" }}>
        <div className="max-w-4xl mx-auto w-full flex items-end justify-between">
          <div className="flex items-end gap-2.5">
            <span className="text-[22px] font-bold text-on leading-none">分类</span>
            <span className="text-[11px] text-mut pb-0.5 tabular-nums">{CHANNELS.length + (restPoolAvailable ? 1 : 0)} 个频道</span>
          </div>
          <button
            onClick={() => push({ kind: "ranks" })}
            className="h-8 px-3 rounded-full bg-s2 border border-line hover:border-primary flex items-center gap-1.5 text-[11.5px] font-semibold text-on pressable transition-colors"
          >
            <ITrophy size={13} className="text-primary" />
            <span>热榜</span>
          </button>
        </div>
      </div>

      <div className="flex-1 scroll-y pb-24 pt-4 max-w-4xl mx-auto w-full">
        {/* 排行榜入口 */}
        <button onClick={() => push({ kind: "ranks" })}
          className="mx-4 mb-6 w-[calc(100%-2rem)] flex items-center gap-3.5 rounded-xl bg-s1 border border-line hover:border-primary px-4 py-3 text-left pressable transition-colors">
          <span className="w-10 h-10 rounded-xl bg-s2 border border-line text-primary flex items-center justify-center shrink-0"><ITrophy size={19} /></span>
          <span className="flex-1 min-w-0">
            <span className="block text-[14.5px] font-bold text-on">排行榜</span>
            <span className="block text-[11px] text-mut mt-0.5">热播榜 · 推荐榜 · 潜力榜</span>
          </span>
          <IChevR size={16} className="text-mut shrink-0" />
        </button>

        {CHANNELS.map((c, ci) => {
          const list = rows[c.cate] || [];
          return (
            <section key={c.cate} aria-label={c.name} className="mb-6 a-rise" style={{ animationDelay: `${Math.min(ci * 50, 300)}ms` }}>
              <button onClick={() => push({ kind: "channel", cate: c.cate, name: c.name })}
                className="w-full flex items-center justify-between px-4 mb-3 text-left pressable group">
                <span className="flex items-center gap-2 min-w-0">
                  <span className="w-1.5 h-3.5 rounded-full bg-primary shrink-0" />
                  <span className="text-[15px] font-bold text-on leading-tight shrink-0">{c.name}</span>
                  <span className="text-[11px] text-mut truncate">{c.desc}</span>
                </span>
                <span className="flex items-center gap-0.5 text-[11.5px] font-medium text-mut group-hover:text-primary transition-colors shrink-0 ml-2">
                  全部<IChevR size={14} />
                </span>
              </button>
              <div className="scroll-x flex gap-3 px-4 snap-x">
                {list.map((v, idx) => (
                  <RowCard
                    key={v.id}
                    v={v}
                    onOpen={() => {
                      const p = getProgress(v.id);
                      push({
                        kind: "feed",
                        videoIds: list.map((x) => x.id),
                        index: idx,
                        title: c.name,
                        startEp: p?.ep,
                        startTime: p?.t,
                      });
                    }}
                  />
                ))}
                {!list.length && <PreviewStatus name={c.name} loading={loading[c.cate] !== false} error={errors[c.cate]} onRetry={() => void loadPreview(c.cate)} />}
              </div>
            </section>
          );
        })}

        {/* 社区帖子 */}
        {restPoolAvailable && (
          <section aria-label="社区帖子" className="mb-6 a-rise">
            <button onClick={() => push({ kind: "posts" })}
              className="w-full flex items-center justify-between px-4 mb-3 text-left pressable group">
              <span className="flex items-center gap-2 min-w-0">
                <span className="w-1.5 h-3.5 rounded-full bg-dim shrink-0" />
                <span className="text-[15px] font-bold text-on leading-tight shrink-0">社区帖子</span>
                <span className="text-[11px] text-mut truncate">图文动态 · 每日更新</span>
              </span>
              <span className="flex items-center gap-0.5 text-[11.5px] font-medium text-mut group-hover:text-primary transition-colors shrink-0 ml-2">
                全部<IChevR size={14} />
              </span>
            </button>
            <div className="scroll-x flex gap-3 px-4 snap-x">
              {posts.map((post) => (
                <button
                  key={post.id}
                  onClick={() => {
                    rememberPostHot(lineKey, post.id, post.hot, activeSpaceId);
                    push({ kind: "post", id: post.id });
                  }}
                  className="w-[122px] shrink-0 text-left snap-start pressable group">
                  <div className="relative w-full aspect-[3/4] rounded-xl overflow-hidden bg-s2 border border-line">
                    <Img src={post.cover} />
                    <div
                      className="pointer-events-none absolute inset-x-0 bottom-0 h-12"
                      style={{ background: "linear-gradient(to top, rgba(0, 0, 0, 0.55), transparent)" }}
                    />
                    <span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded-md bg-black/60 text-[9.5px] font-medium text-white/90 tabular-nums">{fmt(post.hot)}</span>
                  </div>
                  <div className="mt-2 text-[12px] font-semibold text-on clamp-1 leading-snug group-hover:text-primary transition-colors">{post.title}</div>
                </button>
              ))}
              {!posts.length && <PreviewStatus name="社区帖子" loading={loading.posts !== false} error={errors.posts} onRetry={() => void loadPreview("posts")} />}
            </div>
          </section>
        )}

        <div className="px-4 text-center text-[10.5px] text-dim pt-1">— 已展示全部频道 —</div>
      </div>
      {wide && <div />}
    </div>
  );
}

function PreviewStatus({ name, loading, error, onRetry }: { name: string; loading: boolean; error?: string; onRetry: () => void }) {
  if (loading) {
    return (
      <div className="flex items-center gap-3 w-full">
        <SkeletonRowCard />
        <SkeletonRowCard />
        <SkeletonRowCard />
        <span className="text-[11.5px] text-dim shrink-0 px-1">加载中…</span>
      </div>
    );
  }
  if (error) {
    return (
      <div className="w-full rounded-xl bg-s1 border border-line px-4 py-3.5 flex items-center justify-between gap-3">
        <span className="text-[12px] text-mut truncate">{error}</span>
        <button
          aria-label={`重试${name}`}
          onClick={onRetry}
          className="shrink-0 px-3.5 h-8 rounded-full bg-s2 border border-line hover:border-primary text-[11.5px] font-semibold text-primary pressable transition-colors"
        >
          重试
        </button>
      </div>
    );
  }
  return (
    <div className="w-full h-[116px] rounded-xl bg-s1 border border-line flex items-center justify-center text-[12px] text-dim">
      <span>暂无内容</span>
    </div>
  );
}

/* ================= 频道详情页 ================= */
export function ChannelPage({ cate, name, onBack, wide }: { cate: string; name: string; onBack: () => void; wide: boolean }) {
  const { push, getProgress, lineBase, sourceEpoch, activeSpaceId } = useStore(
    useShallow((s) => ({ push: s.push, getProgress: s.getProgress, lineBase: s.lineBase, sourceEpoch: s.sourceEpoch, activeSpaceId: s.activeSpaceId })),
  );
  const lineKey = lineBase || getActiveLineKey();
  const scopeKey = `${activeSpaceId}|${sourceEpoch}|${lineKey}`;
  const [sort, setSort] = useState<"最新" | "最热" | "高分">("最新");
  const [items, setItems] = useState<VideoCard[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const busy = useRef(false);
  const reqSeqRef = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);

  const loadMore = useCallback(async (forcePage?: number) => {
    const next = forcePage ?? (page + 1);
    if (busy.current || (forcePage === undefined && page >= pages && page > 0)) return;
    const seq = ++reqSeqRef.current;
    busy.current = true;
    setLoading(true);
    try {
      const res = await api.category(cate, next, 20);
      if (seq !== reqSeqRef.current) return;
      setItems((prev) => {
        const base = next === 1 ? [] : prev;
        const seen = new Set(base.map((x) => x.id));
        return [...base, ...(res?.items || []).filter((x) => !seen.has(x.id))];
      });
      setPage(next);
      setPages(res?.pagination?.pages || next);
      setErr(null);
    } catch (e) {
      if (seq === reqSeqRef.current) setErr((e as Error).message || "加载失败");
    } finally {
      if (seq === reqSeqRef.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  }, [cate, page, pages]);

  useEffect(() => {
    reqSeqRef.current += 1;
    busy.current = false;
    setItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    void loadMore(1);
    return () => {
      reqSeqRef.current += 1;
      busy.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cate, scopeKey]);

  useEffect(() => {
    const el = sentinel.current;
    if (!el || err) return;
    const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) void loadMore(); }, { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
  }, [loadMore, err]);

  const sorted = [...items].sort((a, b) => {
    if (sort === "最热") return (b.hot || 0) - (a.hot || 0);
    if (sort === "高分") return (b.score || 0) - (a.score || 0);
    return b.id - a.id;
  });

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-canvas border-b border-line" style={{ paddingTop: "calc(var(--sat, 0px) + 10px)" }}>
        <div className="px-3 pb-3 flex items-center gap-2.5 max-w-4xl mx-auto w-full">
          <button onClick={onBack} aria-label="返回" className="w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable transition-colors"><IBack size={20} /></button>
          <span className="w-9 h-9 rounded-xl bg-s2 border border-line text-primary flex items-center justify-center shrink-0"><IGrid size={18} strokeWidth={1.9} /></span>
          <div className="flex-1 min-w-0">
            <div className="text-[17px] font-bold text-on leading-tight">{name}</div>
            <div className="text-[11px] text-mut tabular-nums">共 {items.length} 部 · 已加载 {page}/{Math.max(pages, 1)} 页</div>
          </div>
        </div>
        <div className="px-4 pb-3 flex gap-2 max-w-4xl mx-auto w-full">
          {(["最新", "最热", "高分"] as const).map((s) => (
            <button key={s} onClick={() => setSort(s)}
              className={`px-4 h-8 rounded-full text-[12px] font-semibold pressable transition-colors ${
                sort === s ? "bg-primary text-on-primary" : "bg-s2 border border-line text-mut hover:text-on"
              }`}>{s}</button>
          ))}
        </div>
      </div>
      <div className="flex-1 scroll-y px-4 pt-3.5 pb-8 max-w-4xl mx-auto w-full">
        {sorted.length ? (
          <Masonry
            videos={sorted}
            wide={wide}
            onOpen={(v) => {
              const p = getProgress(v.id);
              push({
                kind: "feed",
                videoIds: sorted.map((x) => x.id),
                index: sorted.findIndex((x) => x.id === v.id),
                title: name,
                startEp: p?.ep,
                startTime: p?.t,
              });
            }}
          />
        ) : err ? (
          <Empty icon={<IGrid size={26} />} title="加载失败" sub={err} action="重试" onAction={() => { void loadMore(1); }} />
        ) : (
          <div className={`grid ${wide ? "grid-cols-3 xl:grid-cols-4" : "grid-cols-2"} gap-3`}>
            {Array.from({ length: wide ? 8 : 6 }).map((_, i) => <SkeletonWaterfallCard key={i} />)}
          </div>
        )}
        <div ref={sentinel} className="h-10" />
        {loading && sorted.length > 0 && <div className="flex justify-center py-3"><div className="w-6 h-6 spinner" /></div>}
        {!loading && err && sorted.length > 0 && (
          <div className="flex justify-center py-3">
            <button onClick={() => { void loadMore(); }} className="px-4 h-8 rounded-full bg-s2 border border-line text-[11.5px] text-primary font-semibold pressable">
              加载更多失败，点击重试
            </button>
          </div>
        )}
        {!loading && !err && page >= pages && sorted.length > 0 && (
          <div className="text-center text-[10.5px] text-dim py-3">— 已经到底啦 —</div>
        )}
      </div>
    </div>
  );
}
