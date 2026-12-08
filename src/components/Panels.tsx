import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, fmt, cover as imageCover } from "../api";
import { handleArticleBodyClick, isHtml, sanitizeHtml } from "../html";
import type { Comment, CommentPage, Episode } from "../types";
import { useStore, useStoreFields, type ArticleFontSize } from "../store";
import { Avatar, Empty, ImageLightbox } from "./ui";
import { IClose, IHeart, ISendF } from "../icons";

/* ================= 选集 ================= */
export function EpisodesPanel({
  videoId: _videoId,
  episodes,
  current,
  onPick,
  onClose,
  bare = false,
  skipHead,
  skipTail,
  onToggleSkipHead,
  onToggleSkipTail,
}: {
  videoId: number;
  episodes: Episode[];
  current: number;
  onPick: (ep: number) => void;
  onClose: () => void;
  /** 嵌在双栏抽屉里时，隐藏自带的标题栏与底注 */
  bare?: boolean;
  skipHead?: number;
  skipTail?: number;
  onToggleSkipHead?: () => void;
  onToggleSkipTail?: () => void;
}) {
  const [asc, setAsc] = useState(true);
  const epIdPrefix = useId();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const activeBtnRef = useRef<HTMLButtonElement>(null);

  const list = useMemo(() => (asc ? episodes : [...episodes].reverse()), [asc, episodes]);

  // 分组区间（超过 30 集时显示分段快捷标签，如 1-30, 31-60 等）
  const chunkSize = 30;
  const chunks = useMemo(() => {
    if (episodes.length <= 30) return [];
    const res: { label: string; startEp: number }[] = [];
    for (let i = 0; i < episodes.length; i += chunkSize) {
      const start = i + 1;
      const end = Math.min(i + chunkSize, episodes.length);
      res.push({ label: `${start}-${end}`, startEp: asc ? start : end });
    }
    return res;
  }, [episodes.length, asc]);

  // 自动将当前播放集数居中对齐
  useEffect(() => {
    const timer = setTimeout(() => {
      if (activeBtnRef.current) {
        activeBtnRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [current]);

  const jumpToEp = (epNum: number) => {
    const el = document.getElementById(`${epIdPrefix}-ep-btn-${epNum}`);
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  };

  return (
    <div className="flex flex-col h-full bg-s1">
      {bare ? (
        <div className="shrink-0 flex items-center justify-between px-4 pb-2">
          <span className="text-[11px] text-mut font-medium">共 {episodes.length} 集 · 正在播第 {current} 集</span>
          <button
            onClick={() => setAsc((v) => !v)}
            className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-s3 border border-line text-[11px] text-primary font-semibold pressable"
          >
            <span>↕</span> {asc ? "正序" : "倒序"}
          </button>
        </div>
      ) : (
        <div className="shrink-0 flex items-center justify-between px-4 h-13 border-b border-line">
          <div className="flex items-center gap-2">
            <span className="text-[15px] font-bold text-on tracking-wide">选集</span>
            <span className="px-2 py-0.5 rounded-full bg-s3 text-[11px] text-mut font-medium">共 {episodes.length} 集</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setAsc((v) => !v)}
              className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-s3 border border-line text-[11px] text-primary font-semibold pressable"
            >
              <span>↕</span> {asc ? "正序" : "倒序"}
            </button>
            <button onClick={onClose} aria-label="关闭" className="w-7 h-7 rounded-full bg-s3 flex items-center justify-center text-mut pressable">
              <IClose size={13} />
            </button>
          </div>
        </div>
      )}

      {/* 跳过片头 / 片尾快捷设定胶囊 */}
      {(onToggleSkipHead || onToggleSkipTail) && (
        <div className="shrink-0 flex items-center gap-2 px-4 py-2 border-b border-line" style={{ background: "var(--p-s2-50)" }}>
          <span className="text-[10.5px] text-dim shrink-0">智能跳片</span>
          {onToggleSkipHead && (
            <button
              type="button"
              onClick={onToggleSkipHead}
              className={`px-2.5 py-1 rounded-full text-[10.5px] font-semibold border transition-colors pressable ${
                skipHead ? "text-primary" : "bg-s3 text-mut border-line hover:text-on"
              }`}
              style={skipHead ? { background: "var(--p-primary-15)", borderColor: "var(--p-primary-30)" } : undefined}
              title={skipHead ? "点击清除片头跳过" : "将当前播放时间设为片头跳过点"}
            >
              {skipHead ? `片头 ${skipHead}s ✕` : "设当前为片头"}
            </button>
          )}
          {onToggleSkipTail && (
            <button
              type="button"
              onClick={onToggleSkipTail}
              className={`px-2.5 py-1 rounded-full text-[10.5px] font-semibold border transition-colors pressable ${
                skipTail ? "text-amber" : "bg-s3 text-mut border-line hover:text-on"
              }`}
              style={skipTail ? { background: "var(--p-amber-15)", borderColor: "var(--p-amber-35)" } : undefined}
              title={skipTail ? "点击清除片尾跳过" : "将当前距片尾时长设为片尾跳过点"}
            >
              {skipTail ? `片尾 ${skipTail}s ✕` : "设当前为片尾"}
            </button>
          )}
        </div>
      )}

      {/* 分段区间横滑标签（>30 集时呈现） */}
      {chunks.length > 0 && (
        <div className="shrink-0 flex items-center gap-1.5 px-4 py-2 overflow-x-auto no-bar border-b border-line">
          {chunks.map((c) => {
            const isChunkActive = Math.ceil(current / chunkSize) === Math.ceil(c.startEp / chunkSize);
            return (
              <button
                key={c.label}
                onClick={() => jumpToEp(c.startEp)}
                className={`shrink-0 px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors border ${
                  isChunkActive ? "text-primary" : "bg-s3 text-mut border-line hover:text-on"
                }`}
                style={isChunkActive ? { background: "var(--p-primary-15)", borderColor: "var(--p-primary-30)" } : undefined}
              >
                {c.label}
              </button>
            );
          })}
        </div>
      )}

      <div ref={scrollContainerRef} className="flex-1 scroll-y px-4 py-3">
        <div className="grid grid-cols-5 gap-2 sm:gap-2.5">
          {list.map((e) => {
            const isCur = e.ep_num === current;
            return (
              <button
                key={e.ep_num}
                id={`${epIdPrefix}-ep-btn-${e.ep_num}`}
                ref={isCur ? activeBtnRef : undefined}
                onClick={() => onPick(e.ep_num)}
                className={`h-11 rounded-xl text-[13px] font-semibold flex items-center justify-center transition-all pressable ${
                  isCur
                    ? "brand-grad shadow-sm ring-1 ring-white/25 scale-[1.02]"
                    : "bg-s3 hover:bg-s4 text-on-85 border border-line"
                }`}
              >
                <span className="tabular-nums">{e.ep_num}</span>
                {isCur && (
                  <span className="flex items-end gap-[2px] h-3 ml-1.5 shrink-0">
                    <span className="w-[2px] h-full bg-white rounded-full animate-[pulse_0.6s_ease-in-out_infinite]" />
                    <span className="w-[2px] h-2/3 bg-white rounded-full animate-[pulse_0.8s_ease-in-out_infinite_150ms]" />
                    <span className="w-[2px] h-4/5 bg-white rounded-full animate-[pulse_0.7s_ease-in-out_infinite_300ms]" />
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {!episodes.length && <div className="text-center text-[12px] text-dim py-12">暂无剧集数据</div>}
      </div>

      {!bare && (
        <div className="shrink-0 px-4 py-2.5 text-[11px] text-mut bg-s2 border-t border-line flex items-center justify-between">
          <span className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-mint animate-pulse" />
            <span>当前播放第 <b className="text-on">{current}</b> 集</span>
          </span>
          <span className="text-[10.5px] text-dim">点选任意集数即刻切换</span>
        </div>
      )}
    </div>
  );
}

/* ================= 评论 ================= */
export function CommentsPanel({ videoId, ep, total, kind = "video", onClose }: {
  videoId: number; ep: number; total: number; kind?: "video" | "post"; onClose: () => void;
}) {
  const { user, setLoginOpen, toast } = useStoreFields("user", "setLoginOpen", "toast");
  const [items, setItems] = useState<Comment[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const canSend = kind !== "post";

  const load = async (p: number) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErr(null);
    try {
      const res: CommentPage | null = kind === "post"
        ? await api.postComments(videoId, p, 20)
        : await api.comments(videoId, ep, p, 20);
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setItems((prev) => {
        const base = p === 1 ? [] : prev;
        const seen = new Set(base.map((x) => x.id));
        return [...base, ...(res?.items || []).filter((x) => !seen.has(x.id))];
      });
      setPage(p);
      setPages(res?.pagination?.pages || 1);
    } catch (e) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setErr((e as Error).message || "评论加载失败");
      if (p === 1) setItems([]);
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    reqSeqRef.current += 1;
    setItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    void load(1);
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId, ep, kind]);

  const send = async () => {
    if (!canSend) {
      toast("帖子评论暂仅支持浏览", "info");
      return;
    }
    const t = text.trim();
    if (!t || sendingRef.current) return;
    if (!user) { setLoginOpen(true); return; }
    const submitSeq = reqSeqRef.current;
    sendingRef.current = true;
    setSending(true);
    try {
      await api.commentSend(videoId, ep, t);
      if (!mountedRef.current || submitSeq !== reqSeqRef.current) return;
      setText("");
      toast("评论已提交，审核通过后展示", "ok");
      void load(1);
    } catch (e) {
      if (mountedRef.current && submitSeq === reqSeqRef.current) {
        toast((e as Error).message || "评论失败", "info");
      }
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  };

  return (
    <div className="flex flex-col h-full bg-s1">
      <div className="shrink-0 flex items-center gap-2 px-4 h-12 border-b border-line">
        <span className="text-[13.5px] font-bold text-on">评论</span>
        <span className="text-[10.5px] text-mut">{kind === "post" ? `${fmt(total)} 条评论` : `${fmt(total)} · 第 ${ep} 集`}</span>
        <button onClick={onClose} aria-label="关闭" className="ml-auto w-7 h-7 rounded-full bg-s3 flex items-center justify-center text-mut pressable">
          <IClose size={13} />
        </button>
      </div>

      <div className="flex-1 scroll-y px-4">
        {items.length ? items.map((c) => (
          <div key={c.id} className="flex gap-2.5 py-3 border-b border-line last:border-0">
            <Avatar size={32} name={c.nickname} hue={(c.user_id * 37) % 360} />
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-[11.5px] font-semibold text-on-90">{c.nickname}</span>
                <span className="text-[10px] text-dim">{c.time}</span>
              </div>
              <p className="text-[12.5px] text-on-80 mt-1 leading-relaxed whitespace-pre-wrap">{c.text}</p>
              {c.reply_count > 0 && (
                <div className="flex items-center gap-3 mt-1.5 text-[10.5px] text-dim">
                  <span>{c.reply_count} 条回复</span>
                </div>
              )}
            </div>
          </div>
        )) : loading ? (
          <div className="flex justify-center py-10"><div className="w-7 h-7 spinner" /></div>
        ) : err ? (
          <Empty icon={<IHeart size={22} />} title="评论加载失败" sub={err} action="重试" onAction={() => { void load(1); }} />
        ) : (
          <Empty icon={<IHeart size={22} />} title="还没有评论" sub={canSend ? "来抢第一个沙发" : "暂无帖子评论"} />
        )}
        {items.length > 0 && (
          <div className="flex justify-center py-4">
            {loading ? <div className="w-5 h-5 spinner" />
              : err ? (
                <button onClick={() => { void load(page + 1); }} className="px-4 h-8 rounded-(--r-ctl) bg-s3 border border-line text-[11.5px] text-primary font-semibold pressable">加载失败，点击重试</button>
              )
              : page < pages ? (
                <button onClick={() => { void load(page + 1); }} className="px-4 h-8 rounded-(--r-ctl) bg-s3 border border-line text-[11.5px] text-on-85 pressable">查看更多</button>
              ) : <span className="text-[10.5px] text-dim">— 到底啦 —</span>}
          </div>
        )}
      </div>

      {canSend ? (
        <form className="shrink-0 flex items-center gap-2 px-3 py-2.5 bg-s2 border-t border-line" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <Avatar size={30} name={user?.nickname || "我"} hue={322} />
          <input ref={inputRef} value={text} onChange={(e) => setText(e.target.value)}
            onFocus={() => { if (!user) setLoginOpen(true); }}
            placeholder={user ? "说点什么…" : "登录后参与评论"}
            className="flex-1 min-w-0 h-9 rounded-(--r-ctl) bg-s3 border border-line px-3.5 text-[12.5px] text-on placeholder-dim outline-none focus:bg-s4" />
          <button type="submit" disabled={!text.trim() || sending}
            className={`w-9 h-9 rounded-full flex items-center justify-center pressable ${text.trim() && !sending ? "brand-grad glow-neon" : "bg-s3 text-dim"}`}>
            {sending ? <span className="w-4 h-4 spinner" /> : <ISendF size={16} />}
          </button>
        </form>
      ) : (
        <div className="shrink-0 px-4 py-3 bg-s2 border-t border-line text-center text-[11.5px] text-mut">
          帖子评论暂仅支持浏览
        </div>
      )}
    </div>
  );
}

/* ================= 图文正文（吃瓜） ================= */
const FONT_OPTIONS: { size: ArticleFontSize; label: string }[] = [
  { size: 13, label: "A-" },
  { size: 15, label: "A" },
  { size: 17, label: "A+" },
];

export function ArticlePanel({ title, html, cover, hot, onClose }: {
  title: string; html: string; cover?: string; hot?: number; onClose: () => void;
}) {
  const { toast, strictSecurity, mediaBase, articleFontSize, setArticleFontSize } = useStore(
    useShallow((s) => ({
      toast: s.toast,
      strictSecurity: s.strictSecurity,
      mediaBase: s.mediaBase,
      articleFontSize: s.articleFontSize,
      setArticleFontSize: s.setArticleFontSize,
    })),
  );
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const hasHtml = useMemo(() => isHtml(html, strictSecurity), [html, strictSecurity]);
  const safeHtml = useMemo(() => sanitizeHtml(html), [html, strictSecurity, mediaBase]);
  const openSafeLink = (url: string) => {
    api.openUrl(url).catch(() => {
      navigator.clipboard?.writeText(url).then(() => toast("链接已复制", "ok")).catch(() => {});
    });
  };
  const coverUrl = cover ? imageCover(cover) : "";

  return (
    <div className="flex flex-col h-full bg-s1">
      <div className="shrink-0 flex items-center gap-2 px-4 h-12 border-b border-line">
        <span className="text-[13.5px] font-bold text-on">图文详情</span>
        {hot ? <span className="text-[10.5px] text-mut">{fmt(hot)} 热度</span> : null}
        <div className="ml-auto flex items-center gap-2">
          <div className="flex items-center bg-s3 rounded-full p-0.5 border border-line" role="group" aria-label="正文字号">
            {FONT_OPTIONS.map((opt) => (
              <button
                key={opt.size}
                type="button"
                onClick={() => setArticleFontSize(opt.size)}
                className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold transition-colors ${
                  articleFontSize === opt.size ? "bg-primary text-on-primary" : "text-mut hover:text-on"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button onClick={onClose} aria-label="关闭" className="w-7 h-7 rounded-full bg-s3 flex items-center justify-center text-mut pressable">
            <IClose size={13} />
          </button>
        </div>
      </div>
      <div className="flex-1 scroll-y px-4 pb-6 pt-3">
        {coverUrl && (
          <img
            src={coverUrl}
            alt={title}
            onClick={() => setLightboxSrc(coverUrl)}
            className="w-full rounded-(--r-md) mb-3 object-cover cursor-zoom-in border border-line"
          />
        )}
        <h2 className="text-[16px] font-bold text-on leading-snug">{title}</h2>
        {hasHtml ? (
          safeHtml ? (
            <div
              className="article-body mt-3"
              style={{ "--article-fs": `${articleFontSize}px` } as React.CSSProperties}
              onClick={(e) => handleArticleBodyClick(e, setLightboxSrc, openSafeLink)}
              onAuxClick={(e) => handleArticleBodyClick(e, setLightboxSrc, openSafeLink)}
              dangerouslySetInnerHTML={{ __html: safeHtml }}
            />
          ) : (
            <p className="text-[12px] text-dim mt-4">这篇内容没有正文，可能只有图片或视频。</p>
          )
        ) : html.trim() ? (
          <div
            className="mt-3 rounded-xl bg-s2 border border-line p-3.5 leading-relaxed text-on whitespace-pre-wrap"
            style={{ fontSize: `${articleFontSize}px` }}
          >
            {html}
          </div>
        ) : (
          <p className="text-[12px] text-dim mt-4">这篇内容没有正文，可能只有图片或视频。</p>
        )}
      </div>
      <ImageLightbox src={lightboxSrc} alt={title} onClose={() => setLightboxSrc(null)} />
    </div>
  );
}
