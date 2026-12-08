import { useMemo, useRef, useState } from "react";
import { fmt } from "../api";
import type { Episode } from "../types";
import { Avatar, SegmentedControl } from "./ui";
import { CommentsPanel, EpisodesPanel } from "./Panels";
import {
  IChevR, IClock, ICommentF, IFileText, IRefresh, IStar, IStarF,
} from "../icons";

type Props = {
  videoId: number;
  kind: "video" | "post";
  title: string;
  desc: string;
  author: string;
  authorId: number;
  score: number;
  hot: number;
  totalEpisodes: number;
  episodes: Episode[];
  currentEp: number;
  faved: boolean;
  followed: boolean;
  restPoolAvailable: boolean;
  hasVideo: boolean;
  commentCount: number;
  skipHead?: number;
  skipTail?: number;
  switchingLine: boolean;
  sleepTimerMinutes: number | null;
  sleepTimerDeadline: number | null;
  playlistCount: number;
  playlistIndex: number;
  onSelectEp: (ep: number) => void;
  onToggleFav: () => void;
  onToggleFollow: () => void;
  onToggleSkipHead: () => void;
  onToggleSkipTail: () => void;
  onFailoverLine: () => void;
  onCancelSleepTimer: () => void;
  onSetSleepTimer?: (minutes: number | null) => void;
  onOpenArticle: () => void;
  onPrevVideo?: () => void;
  onNextVideo?: () => void;
};

/** 移动端影院详情与内联选集区（位于顶部播放器舞台下方） */
export default function CinemaDetailShelf({
  videoId,
  kind,
  title,
  desc,
  author,
  authorId,
  score,
  hot,
  totalEpisodes,
  episodes,
  currentEp,
  faved,
  followed,
  restPoolAvailable,
  hasVideo,
  commentCount,
  skipHead,
  skipTail,
  switchingLine,
  sleepTimerMinutes,
  sleepTimerDeadline,
  playlistCount,
  playlistIndex,
  onSelectEp,
  onToggleFav,
  onToggleFollow,
  onToggleSkipHead,
  onToggleSkipTail,
  onFailoverLine,
  onCancelSleepTimer,
  onSetSleepTimer,
  onOpenArticle,
  onPrevVideo,
  onNextVideo,
}: Props) {
  const [descOpen, setDescOpen] = useState(false);
  const [asc, setAsc] = useState(true);
  const [sleepOpen, setSleepOpen] = useState(false);
  const shelfRef = useRef<HTMLDivElement>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);

  const epList = useMemo(() => (asc ? episodes : [...episodes].reverse()), [asc, episodes]);
  const chunkSize = 30;
  const chunks = useMemo(() => {
    if (episodes.length <= chunkSize) return [];
    const out: { label: string; startEp: number }[] = [];
    for (let i = 0; i < episodes.length; i += chunkSize) {
      const start = i + 1;
      const end = Math.min(i + chunkSize, episodes.length);
      out.push({ label: `${start}-${end}`, startEp: asc ? start : end });
    }
    return out;
  }, [episodes.length, asc]);

  return (
    <div ref={shelfRef} className="cinema-detail-shelf flex-1 scroll-y bg-bg px-4 pt-3.5" style={{ paddingBottom: "calc(var(--sab, 0px) + 40px)" }}>
      <div className="max-w-3xl mx-auto">
        {/* 标题与评分元信息 */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="text-[17px] font-bold text-on leading-snug">{title || "加载中…"}</h1>
            <div className="flex flex-wrap items-center gap-2 mt-1.5 text-[11px] text-mut tabular-nums">
              {score > 0 && <span className="font-bold text-amber">★ {score.toFixed(1)}</span>}
              {episodes.length > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-s2 border border-line text-on">
                  第 {currentEp} / {episodes.length} 集
                </span>
              )}
              {totalEpisodes > 0 && episodes.length === 0 && (
                <span>全 {totalEpisodes} 集</span>
              )}
              {hot > 0 && <span>热度 {fmt(hot)}</span>}
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              if (onSetSleepTimer) setSleepOpen((v) => !v);
              else if (sleepTimerDeadline || sleepTimerMinutes === -1) onCancelSleepTimer();
            }}
            className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-semibold flex items-center gap-1 pressable transition-colors ${
              sleepTimerDeadline || sleepTimerMinutes === -1
                ? "bg-s2 text-amber"
                : "bg-s2/80 text-mut hover:text-on"
            }`}
            title="睡眠定时"
          >
            <IClock size={12} />
            <span>
              {sleepTimerMinutes === -1
                ? "本集停"
                : sleepTimerDeadline
                  ? `${Math.max(1, Math.ceil((sleepTimerDeadline - Date.now()) / 60000))}m`
                  : "定时"}
            </span>
          </button>
        </div>

        {sleepOpen && onSetSleepTimer && (
          <div className="grid grid-cols-6 gap-1.5 mt-3 p-1.5 rounded-[13px] bg-s2/75">
            {([
              [null, "关闭"],
              [15, "15m"],
              [30, "30m"],
              [45, "45m"],
              [60, "60m"],
              [-1, "本集"],
            ] as const).map(([val, label]) => {
              const activeTimer = sleepTimerMinutes === val;
              return (
                <button
                  key={String(val)}
                  type="button"
                  onClick={() => { onSetSleepTimer(val); setSleepOpen(false); }}
                  className={`h-8 rounded-[9px] text-[11px] font-semibold transition-colors pressable ${
                    activeTimer ? "bg-primary text-on-primary shadow-xs" : "bg-s1 text-mut hover:text-on"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}

        {/* 简洁四键操作条（无硬边框瓷砖） */}
        <div className="grid grid-cols-4 gap-2 mt-3.5">
          <button
            type="button"
            onClick={onToggleFav}
            aria-pressed={faved}
            className={`flex flex-col items-center justify-center gap-1 py-2.5 rounded-[13px] text-[11px] font-semibold pressable transition-colors ${
              faved ? "bg-pc text-primary" : "bg-s2/80 text-on hover:bg-s3"
            }`}
          >
            {faved ? <IStarF size={17} className="text-amber" /> : <IStar size={17} />}
            <span>{faved ? "已追剧" : "追剧"}</span>
          </button>

          <button
            type="button"
            onClick={onToggleSkipHead}
            className={`flex flex-col items-center justify-center gap-1 py-2.5 rounded-[13px] text-[11px] font-semibold pressable transition-colors ${
              skipHead ? "bg-pc text-primary" : "bg-s2/80 text-on hover:bg-s3"
            }`}
          >
            <IClock size={16} />
            <span>{skipHead ? `跳头 ${skipHead}s` : "设片头"}</span>
          </button>

          <button
            type="button"
            onClick={onToggleSkipTail}
            className={`flex flex-col items-center justify-center gap-1 py-2.5 rounded-[13px] text-[11px] font-semibold pressable transition-colors ${
              skipTail ? "bg-pc text-amber" : "bg-s2/80 text-on hover:bg-s3"
            }`}
          >
            <IClock size={16} />
            <span>{skipTail ? `跳尾 ${skipTail}s` : "设片尾"}</span>
          </button>

          <button
            type="button"
            onClick={onFailoverLine}
            disabled={switchingLine || !restPoolAvailable}
            title={restPoolAvailable ? "切换备用线路" : "当前标准内容空间不支持多线路切换"}
            className="flex flex-col items-center justify-center gap-1 py-2.5 rounded-[13px] bg-s2/80 text-on hover:bg-s3 text-[11px] font-semibold pressable disabled:opacity-45"
          >
            <IRefresh size={16} className={switchingLine ? "animate-spin" : ""} />
            <span>{switchingLine ? "切线中" : "换线"}</span>
          </button>
        </div>

        {/* 图文帖正文入口 */}
        {kind === "post" && !hasVideo && (
          <button
            type="button"
            onClick={onOpenArticle}
            className="mt-3 w-full h-10 rounded-xl bg-primary text-on-primary text-[12.5px] font-semibold flex items-center justify-center gap-1.5 pressable"
          >
            <IFileText size={16} />
            <span>查看图文详情</span>
          </button>
        )}

        {/* 剧集选集网格（直接内联呈现，免弹窗） */}
        {kind === "video" && episodes.length > 0 && (
          <section className="mt-5">
            <div className="flex items-center justify-between mb-2.5">
              <div className="flex items-center gap-2">
                <span className="text-[14px] font-bold text-on">选集</span>
                <span className="text-[11px] text-mut tabular-nums">共 {episodes.length} 集</span>
              </div>
              <button
                type="button"
                onClick={() => setAsc((v) => !v)}
                className="px-2.5 py-1 rounded-full bg-s1 border border-line text-[11px] text-primary font-semibold pressable"
              >
                ↕ {asc ? "正序" : "倒序"}
              </button>
            </div>

            {chunks.length > 0 && (
              <div className="scroll-x -mx-4 px-4 flex items-center gap-1.5 pb-2">
                {chunks.map((c) => (
                  <button
                    key={c.label}
                    type="button"
                    onClick={() => {
                      shelfRef.current?.querySelector(`[data-ep-btn="${c.startEp}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
                    }}
                    className="shrink-0 px-2.5 py-1 rounded-lg bg-s2 text-[11px] text-mut hover:text-on pressable"
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            )}

            <div className="grid grid-cols-5 gap-2">
              {epList.map((e) => {
                const isCur = e.ep_num === currentEp;
                return (
                  <button
                    key={e.ep_num}
                    id={`ep-btn-${e.ep_num}`}
                    data-ep-btn={e.ep_num}
                    type="button"
                    onClick={() => onSelectEp(e.ep_num)}
                    className={`h-11 rounded-[10px] text-[12.5px] font-semibold transition-all pressable tabular-nums ${
                      isCur
                        ? "bg-primary text-on-primary shadow-[0_2px_10px_var(--p-glow)]"
                        : "bg-s2 hover:bg-s3 text-on"
                    }`}
                  >
                    {e.ep_num}
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* 片单上下文上下部切换（如果来源于热榜/搜索/分类列表） */}
        {playlistCount > 1 && (onPrevVideo || onNextVideo) && (
          <div className="mt-5 flex items-center justify-between gap-2 p-2.5 rounded-xl bg-s1 border border-line">
            <button
              type="button"
              disabled={playlistIndex <= 0}
              onClick={onPrevVideo}
              className="px-3 h-8 rounded-lg bg-s2 text-[11.5px] font-semibold text-on disabled:opacity-40 pressable"
            >
              ‹ 上一部
            </button>
            <span className="text-[11px] text-mut tabular-nums">
              片单第 {playlistIndex + 1} / {playlistCount} 部
            </span>
            <button
              type="button"
              disabled={playlistIndex >= playlistCount - 1}
              onClick={onNextVideo}
              className="px-3 h-8 rounded-lg bg-s2 text-[11.5px] font-semibold text-on disabled:opacity-40 pressable"
            >
              下一部 ›
            </button>
          </div>
        )}

        {/* 简介与作者 */}
        <section className="mt-5 rounded-xl bg-s1 border border-line p-3.5">
          <div className="flex items-center gap-2.5">
            <Avatar size={34} name={author} hue={220} />
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] font-semibold text-on truncate">{author}</div>
              <div className="text-[10.5px] text-mut">内容来源</div>
            </div>
            {restPoolAvailable && authorId > 0 && (
              <button
                type="button"
                onClick={onToggleFollow}
                className={`h-7 px-3 rounded-full text-[11px] font-semibold pressable ${
                  followed ? "bg-s3 text-mut" : "bg-primary text-on-primary"
                }`}
              >
                {followed ? "已关注" : "+ 关注"}
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setDescOpen((v) => !v)}
            className="mt-3 pt-3 border-t border-line w-full text-left pressable"
          >
            <div className="flex items-center justify-between text-[11px] font-semibold text-dim mb-1">
              <span>剧情简介</span>
              <span className="text-primary flex items-center gap-0.5">
                {descOpen ? "收起" : "展开"}
                <IChevR size={11} className={descOpen ? "-rotate-90 transition-transform" : "rotate-90 transition-transform"} />
              </span>
            </div>
            <p className={`text-[12px] leading-relaxed text-mut whitespace-pre-wrap ${descOpen ? "" : "clamp-2"}`}>
              {desc || "暂无简介"}
            </p>
          </button>
        </section>

        {/* 社区评论区（仅在多线路/社区池可用时展示） */}
        {restPoolAvailable && (
          <section className="mt-4">
            <button
              type="button"
              onClick={() => setCommentsOpen((v) => !v)}
              className="w-full h-11 px-3.5 rounded-xl bg-s1 border border-line flex items-center justify-between text-[12.5px] font-semibold text-on pressable"
            >
              <span className="flex items-center gap-2">
                <ICommentF size={15} className="text-primary" />
                <span>剧集评论</span>
                {commentCount > 0 && <span className="text-[11px] text-mut">({fmt(commentCount)})</span>}
              </span>
              <IChevR size={14} className={`text-mut transition-transform ${commentsOpen ? "-rotate-90" : "rotate-90"}`} />
            </button>
            {commentsOpen && (
              <div className="mt-2 rounded-xl overflow-hidden border border-line h-[360px]">
                <CommentsPanel videoId={videoId} ep={currentEp} total={commentCount} kind={kind} onClose={() => setCommentsOpen(false)} />
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

/** 桌面右侧停靠面板（选集 / 详情 / 评论） */
export function DesktopCinemaDock({
  tab,
  onTab,
  videoId,
  kind,
  title,
  desc,
  author,
  authorId,
  score,
  hot,
  episodes,
  currentEp,
  followed,
  commentCount,
  restPoolAvailable,
  skipHead,
  skipTail,
  onSelectEp,
  onToggleFollow,
  onToggleSkipHead,
  onToggleSkipTail,
  onClose,
}: {
  tab: "episodes" | "detail" | "comments";
  onTab: (t: "episodes" | "detail" | "comments") => void;
  videoId: number;
  kind: "video" | "post";
  title: string;
  desc: string;
  author: string;
  authorId: number;
  score: number;
  hot: number;
  episodes: Episode[];
  currentEp: number;
  followed: boolean;
  commentCount: number;
  restPoolAvailable: boolean;
  skipHead?: number;
  skipTail?: number;
  onSelectEp: (ep: number) => void;
  onToggleFollow: () => void;
  onToggleSkipHead: () => void;
  onToggleSkipTail: () => void;
  onClose: () => void;
}) {
  return (
    <aside className="w-[340px] shrink-0 desktop-dock flex flex-col min-h-0">
      <div className="shrink-0 px-3 py-2.5 border-b border-line">
        <SegmentedControl
          ariaLabel="剧集侧栏"
          value={tab}
          onChange={(k) => onTab(k)}
          options={[
            { value: "episodes", label: "选集" },
            { value: "detail", label: "详情" },
            ...(restPoolAvailable ? [{ value: "comments" as const, label: "评论" }] : []),
          ]}
        />
      </div>

      <div className="flex-1 min-h-0">
        {tab === "episodes" ? (
          <EpisodesPanel
            bare
            videoId={videoId}
            episodes={episodes}
            current={currentEp}
            onPick={onSelectEp}
            onClose={onClose}
            skipHead={skipHead}
            skipTail={skipTail}
            onToggleSkipHead={onToggleSkipHead}
            onToggleSkipTail={onToggleSkipTail}
          />
        ) : tab === "comments" && restPoolAvailable ? (
          <CommentsPanel videoId={videoId} ep={currentEp} total={commentCount} kind={kind} onClose={onClose} />
        ) : (
          <div className="h-full scroll-y p-4">
            <h2 className="text-[15px] font-bold text-on leading-snug">{title}</h2>
            <div className="flex flex-wrap items-center gap-2 mt-2 text-[11px] text-mut tabular-nums">
              {score > 0 && <span className="font-bold text-amber">★ {score.toFixed(1)}</span>}
              {episodes.length > 0 && <span>共 {episodes.length} 集</span>}
              {hot > 0 && <span>热度 {fmt(hot)}</span>}
            </div>
            <div className="mt-4 flex items-center gap-2.5 rounded-xl bg-s2 border border-line p-2.5">
              <Avatar size={34} name={author} hue={220} />
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] font-semibold text-on truncate">{author}</div>
                <div className="text-[10.5px] text-mut">来源</div>
              </div>
              {restPoolAvailable && authorId > 0 && (
                <button
                  type="button"
                  onClick={onToggleFollow}
                  className={`h-7 px-3 rounded-full text-[11px] font-semibold pressable ${
                    followed ? "bg-s3 text-mut" : "bg-primary text-on-primary"
                  }`}
                >
                  {followed ? "已关注" : "+ 关注"}
                </button>
              )}
            </div>
            <div className="mt-4">
              <div className="text-[11px] font-semibold text-dim mb-1.5">简介</div>
              <p className="text-[12px] leading-relaxed text-mut whitespace-pre-wrap">{desc || "暂无简介"}</p>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
