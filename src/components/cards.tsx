import { memo, useCallback, useRef } from "react";
import { fmt } from "../api";
import type { VideoCard } from "../types";
import { IPlayF, IStarF } from "../icons";
import { Img } from "./ui";

/* ——— 瀑布流卡片（3:4 纯净海报 + 下方片名/评分/标签） ——— */
export const WaterfallCard = memo(function WaterfallCard({ v, onOpen }: { v: VideoCard; onOpen: (v: VideoCard) => void }) {
  return (
    <button
      onClick={() => onOpen(v)}
      className="group w-full text-left pressable block active:scale-[0.98] transition-transform"
    >
      <div className="relative w-full aspect-[3/4] rounded-[14px] overflow-hidden bg-s2 border border-line apple-card-frame transition-shadow duration-300 group-hover:elev-2">
        <Img src={v.cover} className="transition-transform duration-500 ease-out group-hover:scale-[1.04]" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-14 scrim-bottom" />
        <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded-full text-[10px] font-medium text-white/95 border border-white/12 tabular-nums"
          style={{ background: "rgba(18,18,22,0.58)", backdropFilter: "saturate(160%) blur(12px)" }}>
          {v.is_finished ? "完结" : `更新至${v.episode_count}集`}
        </span>
      </div>

      <div className="pt-2 px-0.5">
        <div className="text-[13.5px] font-semibold tracking-[-0.01em] text-on leading-[1.35] clamp-2 group-hover:text-primary transition-colors">
          {v.title}
        </div>
        <div className="flex items-center gap-1.5 mt-1 text-[11px] text-mut">
          {v.score > 0 && (
            <span className="inline-flex items-center gap-0.5 font-bold text-amber shrink-0 tabular-nums">
              <IStarF size={10} />
              <span>{v.score.toFixed(1)}</span>
            </span>
          )}
          <span className="truncate text-dim">
            {v.tags?.[0] || v.author?.name || "精选短剧"}
          </span>
          <span className="ml-auto inline-flex items-center gap-0.5 text-mut font-medium shrink-0 tabular-nums">
            <IPlayF size={9} className="text-primary" />
            <span>{fmt(v.hot)}</span>
          </span>
        </div>
      </div>
    </button>
  );
});

/* ——— 对齐稳定的 Grid 卡片流（无 CSS columns 跨列重排跳动） ——— */
export const Masonry = memo(function Masonry({ videos, onOpen, wide = false, gap = "gap-3" }: {
  videos: VideoCard[]; onOpen: (v: VideoCard) => void; wide?: boolean; gap?: string;
}) {
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const handleOpen = useCallback((v: VideoCard) => {
    onOpenRef.current(v);
  }, []);
  return (
    <div className={`grid ${wide ? "grid-cols-3 xl:grid-cols-4" : "grid-cols-2"} ${gap}`}>
      {videos.map((v) => (
        <WaterfallCard key={v.id} v={v} onOpen={handleOpen} />
      ))}
    </div>
  );
});

/* ——— 分类/热播横向卡片（3:4 纯净海报 + 下方标题/评分） ——— */
export const RowCard = memo(function RowCard({ v, onOpen, rank }: { v: VideoCard; onOpen: () => void; rank?: number }) {
  const rankClass =
    rank === 1
      ? "rank-badge-1"
      : rank === 2
        ? "rank-badge-2"
        : rank === 3
          ? "rank-badge-3"
          : "bg-black/60 backdrop-blur-md text-white/90 border border-white/15";

  return (
    <button onClick={onOpen} className="w-[122px] shrink-0 text-left snap-start pressable group active:scale-[0.98] transition-transform">
      <div className="relative w-full aspect-[3/4] rounded-[14px] overflow-hidden bg-s2 border border-line apple-card-frame transition-shadow duration-300 group-hover:elev-2">
        <Img src={v.cover} className="transition-transform duration-500 ease-out group-hover:scale-[1.04]" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 scrim-bottom" />

        {rank !== undefined && (
          <span className={`absolute top-1.5 left-1.5 px-2 py-0.5 rounded-full text-[10px] font-bold tracking-tight tabular-nums ${rankClass}`}>
            TOP {rank}
          </span>
        )}

        <span className="absolute bottom-1.5 right-1.5 px-2 py-0.5 rounded-full text-[9.5px] font-medium text-white/95 border border-white/12 tabular-nums"
          style={{ background: "rgba(18,18,22,0.58)", backdropFilter: "saturate(160%) blur(12px)" }}>
          {v.is_finished ? "完结" : `${v.episode_count}集`}
        </span>
      </div>
      <div className="mt-2 text-[12.5px] font-semibold text-on clamp-1 leading-tight group-hover:text-primary transition-colors">
        {v.title}
      </div>
      <div className="flex items-center gap-1.5 text-[10.5px] text-mut clamp-1 mt-0.5">
        {v.score > 0 && <span className="text-amber font-bold shrink-0 tabular-nums">{v.score.toFixed(1)} 分</span>}
        <span className="truncate text-dim">{v.tags?.slice(0, 2).join(" · ") || "短剧"}</span>
      </div>
    </button>
  );
});

/* ——— 骨架卡片 ——— */
export function SkeletonWaterfallCard() {
  return (
    <div className="w-full">
      <div className="w-full aspect-[3/4] rounded-[14px] shimmer border border-line" />
      <div className="pt-2 px-0.5">
        <div className="w-4/5 h-3.5 shimmer rounded-md mb-1.5" />
        <div className="w-2/5 h-2.5 shimmer rounded-md opacity-75" />
      </div>
    </div>
  );
}

export function SkeletonRowCard() {
  return (
    <div className="w-[122px] shrink-0 text-left snap-start">
      <div className="w-full aspect-[3/4] rounded-[14px] shimmer border border-line" />
      <div className="mt-2 w-4/5 h-3 shimmer rounded-md" />
      <div className="mt-1 w-1/2 h-2.5 shimmer rounded-md opacity-75" />
    </div>
  );
}

/* ——— 排行榜条目 ——— */
export const RankRow = memo(function RankRow({ item, onOpen, metricMax }: {
  item: { rank: number; video_id: number; title: string; cover: string; tags: string[]; score: number; metric_value: number; metric_label: string };
  onOpen: () => void; metricMax: number;
}) {
  const i = item.rank - 1;
  const rankBadgeClass =
    i === 0 ? "rank-badge-1" :
    i === 1 ? "rank-badge-2" :
    i === 2 ? "rank-badge-3" :
    "bg-s4 text-dim font-bold";

  return (
    <button
      onClick={onOpen}
      className="w-full flex items-center gap-3 p-2.5 rounded-[14px] text-left mb-2 pressable a-rise border border-line bg-s1 hover:bg-s2 apple-card-frame transition-all"
      style={{ animationDelay: `${Math.min(i * 35, 300)}ms` }}
    >
      <span className={`w-7 h-7 rounded-lg flex items-center justify-center text-[13px] shrink-0 tabular-nums ${rankBadgeClass}`}>
        {item.rank}
      </span>
      <div className="relative w-[52px] h-[70px] rounded-lg overflow-hidden bg-s3 shrink-0 border border-line">
        <Img src={item.cover} />
        {item.score > 0 && (
          <span className="absolute bottom-1 right-1 px-1 rounded bg-black/65 backdrop-blur-xs text-[9px] font-bold text-amber">
            {item.score.toFixed(1)}
          </span>
        )}
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-[12.5px] font-semibold text-on clamp-2 leading-snug">{item.title}</div>
        <div className="flex items-center gap-2 mt-1.5">
          <span className="text-[10px] text-mut truncate">{item.tags?.slice(0, 2).join(" · ") || "短剧"}</span>
          <span className="flex items-center gap-0.5 text-[10px] font-bold text-primary ml-auto tabular-nums">{fmt(item.metric_value)}</span>
        </div>
        <div className="mt-1.5 h-[3.5px] rounded-full bg-s3 overflow-hidden">
          <div
            className="h-full rounded-full brand-grad"
            style={{ width: `${Math.max(6, Math.round((item.metric_value / Math.max(1, metricMax)) * 100))}%` }}
          />
        </div>
      </div>
    </button>
  );
});
