import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, cover, fmt, isMobile } from "../api";
import { fetchPostDetail, getActiveLineKey } from "../queries";
import { getRememberedPostHot, rememberPostHot } from "../schemas";
import type { Post } from "../types";
import { useStore, type ArticleFontSize } from "../store";
import { SkeletonWaterfallCard } from "../components/cards";
import { Empty, ImageLightbox, Img } from "../components/ui";
import Player from "../components/Player";
import { IBack, IFireF, IPlayF } from "../icons";
import { handleArticleBodyClick, isHtml, sanitizeHtml } from "../html";

const FONT_OPTIONS: { size: ArticleFontSize; label: string }[] = [
  { size: 13, label: "A-" },
  { size: 15, label: "A" },
  { size: 17, label: "A+" },
];

/* ================= 吃瓜列表 ================= */
export function PostsPage({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { push, lineBase, activeSpaceId, sourceEpoch } = useStore(
    useShallow((s) => ({ push: s.push, lineBase: s.lineBase, activeSpaceId: s.activeSpaceId, sourceEpoch: s.sourceEpoch })),
  );
  const lineKey = lineBase || getActiveLineKey();
  const scopeKey = `${activeSpaceId}|${sourceEpoch}|${lineKey}`;
  const [items, setItems] = useState<Post[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const busy = useRef(false);
  const reqSeqRef = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);

  const loadMore = useCallback(async (forcePage?: number) => {
    const targetPage = forcePage ?? (page + 1);
    if (busy.current || (forcePage === undefined && page >= pages && page > 0)) return;
    const seq = ++reqSeqRef.current;
    busy.current = true;
    setLoading(true);
    try {
      const res = await api.posts(targetPage, 20);
      if (seq !== reqSeqRef.current) return;
      setItems((prev) => {
        const base = targetPage === 1 ? [] : prev;
        const seen = new Set(base.map((x) => x.id));
        return [...base, ...(res?.items || []).filter((x) => !seen.has(x.id))];
      });
      setPage(targetPage);
      setPages(res?.pagination?.pages || targetPage);
      setErr(null);
    } catch (e) {
      if (seq === reqSeqRef.current) {
        setErr((e as Error).message || "加载失败");
      }
    } finally {
      if (seq === reqSeqRef.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  }, [page, pages]);

  useEffect(() => {
    reqSeqRef.current += 1;
    busy.current = false;
    setItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    void loadMore(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || err) return;
    const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) void loadMore(); }, { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
  }, [loadMore, err]);

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-canvas border-b border-line px-3 pb-2.5" style={{ paddingTop: "calc(var(--sat, 0px) + 10px)" }}>
        <div className="flex items-center gap-2 max-w-4xl mx-auto w-full">
          <button onClick={onBack} aria-label="返回" className="w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable transition-colors"><IBack size={19} /></button>
          <span className="text-[17px] font-bold text-on">社区帖子</span>
          <span className="text-[11px] text-mut ml-1">图文动态</span>
        </div>
      </div>
      <div className="flex-1 scroll-y px-4 pt-4 pb-8 max-w-4xl mx-auto w-full">
        {items.length ? (
          <div className={`grid ${wide ? "grid-cols-3 xl:grid-cols-4" : "grid-cols-2"} gap-3`}>
            {items.map((p) => (
              <button
                key={p.id}
                onClick={() => {
                  rememberPostHot(lineKey, p.id, p.hot, activeSpaceId);
                  push({ kind: "post", id: p.id });
                }}
                className="w-full text-left pressable group block">
                <div className="relative w-full aspect-[3/4] rounded-xl overflow-hidden bg-s2 border border-line">
                  <Img src={p.cover} />
                  <div
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-12"
                    style={{ background: "linear-gradient(to top, rgba(0, 0, 0, 0.55), transparent)" }}
                  />
                  <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-black/60 text-[10px] font-medium text-white/95 tabular-nums">
                    <IFireF size={10} className="text-amber" />
                    <span>{fmt(p.hot)}</span>
                  </span>
                </div>
                <div className="pt-2 px-0.5 text-[12.5px] font-semibold text-on clamp-2 leading-snug group-hover:text-primary transition-colors">
                  {p.title}
                </div>
              </button>
            ))}
          </div>
        ) : loading ? (
          <div className={`grid ${wide ? "grid-cols-3 xl:grid-cols-4" : "grid-cols-2"} gap-3`}>
            {Array.from({ length: wide ? 8 : 6 }).map((_, i) => <SkeletonWaterfallCard key={i} />)}
          </div>
        ) : err ? (
          <Empty icon={<IFireF size={26} />} title="加载失败" sub={err} action="重试" onAction={() => { void loadMore(); }} />
        ) : (
          <Empty icon={<IFireF size={26} />} title="暂无社区内容" sub="稍后再来看看" />
        )}
        <div ref={sentinel} className="h-10" />
        {loading && items.length > 0 && <div className="flex justify-center py-2"><div className="w-6 h-6 spinner" /></div>}
        {!loading && err && items.length > 0 && (
          <div className="flex justify-center py-3">
            <button onClick={() => { void loadMore(); }} className="px-4 h-8 rounded-full bg-s2 border border-line text-[11.5px] text-primary font-semibold pressable">
              加载更多失败，点击重试
            </button>
          </div>
        )}
        {!loading && !err && page >= pages && items.length > 0 && (
          <div className="py-4 text-center text-[11px] text-dim">— 已经到底啦 —</div>
        )}
      </div>
    </div>
  );
}

/* ================= 吃瓜详情（网页式浏览 + 字号调节 + Lightbox） ================= */
export function PostDetail({ id, onBack, active = true }: { id: number; onBack: () => void; active?: boolean }) {
  const { toast, strictSecurity, mediaBase, muted, setMuted, articleFontSize, setArticleFontSize, lineBase, activeSpaceId, sourceEpoch } = useStore(
    useShallow((s) => ({
      toast: s.toast,
      strictSecurity: s.strictSecurity,
      mediaBase: s.mediaBase,
      muted: s.muted,
      setMuted: s.setMuted,
      articleFontSize: s.articleFontSize,
      setArticleFontSize: s.setArticleFontSize,
      lineBase: s.lineBase,
      activeSpaceId: s.activeSpaceId,
      sourceEpoch: s.sourceEpoch,
    })),
  );
  const lineKey = lineBase || getActiveLineKey();
  const [post, setPost] = useState<(Post & { content?: string; video_url?: string }) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [play, setPlay] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const content = post?.content || "";
  const safeHtml = useMemo(() => sanitizeHtml(content), [content, strictSecurity, mediaBase]);
  const openSafeLink = (url: string) => {
    api.openUrl(url).catch(() => {
      navigator.clipboard?.writeText(url).then(() => toast("链接已复制", "ok")).catch(() => {});
    });
  };

  useEffect(() => {
    let alive = true;
    setPost(null);
    setErr(null);
    setPlay(false);
    fetchPostDetail(id, lineKey)
      .then((p) => { if (alive) setPost(p); })
      .catch((e) => { if (alive) setErr((e as Error).message || "加载失败"); });
    return () => { alive = false; };
  }, [id, lineKey, activeSpaceId, sourceEpoch, retrySeq]);

  const coverUrl = post?.cover ? cover(post.cover) : "";
  const displayHot = post
    ? (post.hot > 0 ? post.hot : (post.counts?.hot ?? getRememberedPostHot(lineKey, id, activeSpaceId) ?? 0))
    : 0;

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div
        className="shrink-0 bg-canvas border-b border-line px-3"
        style={{
          paddingTop: isMobile ? "calc(var(--sat, 0px) + 8px)" : 6,
          paddingBottom: isMobile ? 8 : 6,
        }}
      >
        <div className="flex items-center gap-2 max-w-3xl mx-auto w-full min-h-[38px]">
          <button onClick={onBack} aria-label="返回" className="w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable transition-colors"><IBack size={19} /></button>
          <span className="text-[14.5px] font-bold text-on">帖子详情</span>
          <div className="ml-auto flex items-center bg-s2 rounded-full p-0.5 border border-line" role="group" aria-label="正文字号">
            {FONT_OPTIONS.map((opt) => (
              <button
                key={opt.size}
                type="button"
                onClick={() => setArticleFontSize(opt.size)}
                className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold transition-colors ${
                  articleFontSize === opt.size ? "bg-primary text-on-primary" : "text-mut hover:text-on"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex-1 scroll-y flex flex-col w-full">
        {err ? (
          <div className="flex-1 bg-bg max-w-3xl mx-auto w-full pb-10">
            <Empty icon={<IFireF size={26} />} title="加载失败" sub={err} action="重试" onAction={() => setRetrySeq((n) => n + 1)} />
          </div>
        ) : !post ? (
          <div className="flex-1 bg-bg max-w-3xl mx-auto w-full pb-10 animate-pulse">
            <div className="w-full bg-s2" style={{ height: "min(40vh, 360px)" }} />
            <div className="px-4 pt-4 space-y-3">
              <div className="w-4/5 h-5 rounded-md bg-s2" />
              <div className="w-2/5 h-3.5 rounded-md bg-s2" />
              <div className="w-full h-24 rounded-xl bg-s1 border border-line" />
            </div>
          </div>
        ) : (
          <>
            <div className="relative shrink-0 w-full max-w-3xl mx-auto bg-black" style={{ height: "min(40vh, 360px)" }}>
              {play && post.video_url ? (
                <Player src={post.video_url} poster={cover(post.cover)} autoPlay active={active} controls muted={muted}
                  onToggleMute={() => setMuted((m) => !m)} diagnosticContext={{ video_id: id, active }} className="w-full h-full" />
              ) : (
                <button
                  type="button"
                  aria-label={post.video_url ? "播放视频" : "查看大图"}
                  onClick={() => {
                    if (post.video_url) setPlay(true);
                    else if (coverUrl) setLightboxSrc(coverUrl);
                    else toast("该帖子没有视频", "info");
                  }}
                  className={`absolute inset-0 ${post.video_url ? "cursor-pointer" : coverUrl ? "cursor-zoom-in" : "cursor-default"}`}
                >
                  <Img src={post.cover} eager />
                  {post.video_url && (
                    <span className="absolute inset-0 flex items-center justify-center">
                      <span className="w-14 h-14 rounded-full bg-black/55 border border-white/15 flex items-center justify-center">
                        <IPlayF size={24} className="text-white ml-0.5" />
                      </span>
                    </span>
                  )}
                </button>
              )}
            </div>
            <div className="flex-1 bg-bg w-full">
              <div className="max-w-3xl mx-auto px-4 pt-4 pb-10">
              <h1 className="text-[17px] font-bold text-on leading-snug">{post.title}</h1>
              <div className="flex flex-wrap items-center gap-2 mt-2 text-[11px] text-mut tabular-nums">
                {(post.publish_time || post.created_at) && <span>{post.publish_time || post.created_at}</span>}
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-s2 border border-line text-on">
                  <IFireF size={10} className="text-amber" />
                  {fmt(displayHot)}
                </span>
              </div>
              {!!post.tags?.length && (
                <div className="flex flex-wrap gap-1.5 mt-3">
                  {post.tags.slice(0, 8).map((t) => (
                    <span key={t} className="px-2.5 py-0.5 rounded-full bg-s2 border border-line text-[11px] text-mut">#{t}</span>
                  ))}
                </div>
              )}
              {post.content && (
                isHtml(post.content, strictSecurity)
                  ? (
                    <div
                      className="article-body mt-4"
                      style={{ "--article-fs": `${articleFontSize}px` } as React.CSSProperties}
                      onClick={(e) => handleArticleBodyClick(e, setLightboxSrc, openSafeLink)}
                      onAuxClick={(e) => handleArticleBodyClick(e, setLightboxSrc, openSafeLink)}
                      dangerouslySetInnerHTML={{ __html: safeHtml }}
                    />
                  ) : (
                    <div
                      className="mt-4 rounded-xl bg-s1 border border-line p-4 leading-relaxed text-on whitespace-pre-wrap"
                      style={{ fontSize: `${articleFontSize}px` }}
                    >
                      {post.content}
                    </div>
                  )
              )}
              </div>
            </div>
          </>
        )}
      </div>
      <ImageLightbox src={lightboxSrc} alt={post?.title || ""} onClose={() => setLightboxSrc(null)} />
    </div>
  );
}
