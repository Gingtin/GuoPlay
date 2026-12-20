import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { APP_VERSION, fmt, fmtTime, isMobile, platform } from "../api";
import { fetchVideoDetail, getActiveLineKey } from "../queries";
import type { Detail } from "../types";
import { useStore, type WatchProgress } from "../store";
import { Avatar, Empty, Img, Modal, SegmentedControl, useLongPress } from "../components/ui";
import SpaceSwitchModal from "../components/SpaceSwitchModal";
import { IChevR, IClock, IClose, ILockF, ILogout, IPlayF, ISettings, IStar, ITrash, IUser } from "../icons";

type FilterKind = "all" | "watching" | "finished";

function isCompleted(p: WatchProgress | undefined): boolean {
  if (!p || p.dur <= 0) return false;
  return p.t >= p.dur - 3 || p.t / p.dur >= 0.95;
}

function ProfileCard({
  detail,
  progress,
  tab,
  showRemove,
  onOpen,
  onLongAction,
  onQuickRemove,
}: {
  detail: Detail;
  progress?: WatchProgress;
  tab: "fav" | "history";
  showRemove: boolean;
  onOpen: () => void;
  onLongAction: () => void;
  onQuickRemove: () => void;
}) {
  const lp = useLongPress(() => onLongAction(), 460);
  const done = isCompleted(progress);
  const pct = progress && progress.dur > 0 ? Math.min(100, Math.round((progress.t / progress.dur) * 100)) : 0;

  return (
    <div className="group relative flex flex-col">
      <button
        type="button"
        {...lp}
        onClick={onOpen}
        className="relative w-full text-left pressable block active:scale-[0.98] transition-transform"
      >
        <div className="relative w-full aspect-[3/4] rounded-xl overflow-hidden bg-s1 border border-line elev-1">
          <Img src={detail.cover} />
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 h-14"
            style={{ background: "linear-gradient(to top, rgba(0, 0, 0, 0.7), transparent)" }}
          />
          {progress ? (
            <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded-full bg-black/78 text-[9.5px] font-semibold text-white/95 border border-white/12 tabular-nums">
              {done ? "已看完" : `第${progress.ep}集${progress.t > 3 ? ` · ${fmtTime(progress.t)}` : ""}`}
            </span>
          ) : (
            <span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded-full bg-black/78 text-[9.5px] font-semibold text-white/95 border border-white/12 tabular-nums">
              {detail.is_finished ? "完结" : `${detail.episode_count || detail.episodes?.length || 1}集`}
            </span>
          )}
          {progress && pct > 0 && (
            <div className="absolute inset-x-0 bottom-0 h-[2.5px] bg-white/15">
              <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
        <div className="pt-1.5 px-0.5">
          <div className="text-[12px] font-semibold text-on clamp-2 leading-snug group-hover:text-primary transition-colors">
            {detail.title}
          </div>
        </div>
      </button>

      {(!isMobile || showRemove) && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onQuickRemove();
          }}
          aria-label={tab === "fav" ? `移除收藏 ${detail.title}` : `删除记录 ${detail.title}`}
          title={tab === "fav" ? "移出收藏" : "删除记录"}
          className={`absolute top-1.5 right-1.5 w-7 h-7 rounded-full bg-black/75 hover:bg-danger text-white/90 hover:text-white border border-white/15 flex items-center justify-center transition-opacity pressable ${
            showRemove ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          }`}
        >
          <IClose size={12} />
        </button>
      )}
    </div>
  );
}

/* 我的：资料卡 + 我的收藏 / 观看历史（全量加载 + 本地过滤 + 长按/快捷移除 + 应用内 Modal 确认）。 */
export default function Profile({ wide }: { wide: boolean }) {
  const {
    user, setLoginOpen, logout, history, favs, getProgress,
    removeFav, removeHistory, clearHistory, push, lineBase, toast,
    sourceProfileReady, sourceEpoch, sourceConfigured, sourceProfile, activeSpaceId, restPoolAvailable,
  } = useStore(
    useShallow((s) => ({
      user: s.user,
      setLoginOpen: s.setLoginOpen,
      logout: s.logout,
      history: s.history,
      favs: s.favs,
      getProgress: s.getProgress,
      removeFav: s.removeFav,
      removeHistory: s.removeHistory,
      clearHistory: s.clearHistory,
      push: s.push,
      lineBase: s.lineBase,
      toast: s.toast,
      sourceProfileReady: s.sourceProfileReady,
      sourceEpoch: s.sourceEpoch,
      sourceConfigured: s.sourceConfigured,
      sourceProfile: s.sourceProfile,
      activeSpaceId: s.activeSpaceId,
      restPoolAvailable: s.restPoolAvailable,
    })),
  );
  const [tab, setTab] = useState<"fav" | "history">("fav");
  const [filter, setFilter] = useState<FilterKind>("all");
  const [keyword, setKeyword] = useState("");
  const [detailMap, setDetailMap] = useState<Record<number, Detail>>({});
  const detailMapRef = useRef<Record<number, Detail>>({});
  detailMapRef.current = detailMap;
  const [loading, setLoading] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [editMode, setEditMode] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [actionItem, setActionItem] = useState<Detail | null>(null);
  const [spaceOpen, setSpaceOpen] = useState(false);
  const activeSpace = sourceProfile?.spaces.find((s) => s.id === activeSpaceId);

  const lineKey = lineBase || getActiveLineKey();
  const ids = useMemo(
    () => (tab === "fav" ? favs : history.map((h) => h.id)),
    [tab, favs, history],
  );
  const idsKey = ids.join(",");

  useEffect(() => {
    detailMapRef.current = {};
    setDetailMap({});
  }, [lineKey, sourceEpoch, activeSpaceId]);

  useEffect(() => {
    let alive = true;
    if (!sourceConfigured || !ids.length) {
      setLoading(false);
      setDetailMap({});
      return;
    }
    const missing = ids.filter((id) => !detailMapRef.current[id]);
    if (!missing.length) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const loadAll = async () => {
      const BATCH_SIZE = 6;
      for (let i = 0; i < missing.length; i += BATCH_SIZE) {
        if (!alive) return;
        const chunk = missing.slice(i, i + BATCH_SIZE);
        const rs = await Promise.allSettled(chunk.map((id) => fetchVideoDetail(id, lineKey)));
        if (!alive) return;
        const patch: Record<number, Detail> = {};
        let hasPatch = false;
        for (const r of rs) {
          if (r.status === "fulfilled" && r.value?.id) {
            patch[r.value.id] = r.value;
            hasPatch = true;
          }
        }
        if (hasPatch) {
          setDetailMap((prev) => ({ ...prev, ...patch }));
        }
      }
      if (alive) setLoading(false);
    };
    void loadAll();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, lineKey, sourceConfigured, reloadTick]);

  const orderedCards = useMemo(() => {
    return ids.map((id) => detailMap[id]).filter((d): d is Detail => Boolean(d));
  }, [ids, detailMap]);

  const filteredCards = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return orderedCards.filter((c) => {
      const p = getProgress(c.id);
      if (filter === "finished" && !isCompleted(p)) return false;
      if (filter === "watching" && (!p || isCompleted(p))) return false;
      if (q) {
        const hitTitle = c.title.toLowerCase().includes(q);
        const hitTag = (c.tags || []).some((t) => t.toLowerCase().includes(q));
        if (!hitTitle && !hitTag) return false;
      }
      return true;
    });
  }, [orderedCards, filter, keyword, getProgress]);

  const openCard = (c: Detail) => {
    const p = getProgress(c.id);
    const listIds = filteredCards.map((x) => x.id);
    const idx = listIds.indexOf(c.id);
    push({
      kind: "feed",
      videoIds: listIds.length ? listIds : [c.id],
      index: idx >= 0 ? idx : 0,
      title: tab === "fav" ? "我的收藏" : "观看历史",
      startEp: p?.ep,
      startTime: p?.t,
    });
  };

  const removeEntry = (c: Detail) => {
    if (tab === "fav") {
      removeFav(c.id);
      toast(`已将「${c.title}」移出收藏`, "info");
    } else {
      removeHistory(c.id);
      toast(`已删除「${c.title}」观看记录`, "info");
    }
  };

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 apple-glass-chrome border-b border-line px-4 pb-2.5 flex items-center gap-2 max-w-4xl mx-auto w-full" style={{ paddingTop: "calc(var(--sat, 0px) + 12px)" }}>
        <h1 className="text-[28px] font-bold tracking-[-0.025em] text-on leading-none">我的</h1>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSpaceOpen(true)}
            aria-label="空间"
            className="h-9 px-3 rounded-full bg-s2 border border-line flex items-center gap-1.5 text-[12px] font-semibold text-on hover:border-primary pressable"
          >
            <ILockF size={13} className={activeSpace?.locked ? "text-primary" : "text-mut"} />
            <span>{activeSpace?.name || "空间"}</span>
          </button>
          <button
            type="button"
            onClick={() => push({ kind: "settings" })}
            aria-label="设置"
            className="w-9 h-9 rounded-full bg-s2 border border-line flex items-center justify-center text-mut hover:text-on pressable"
          >
            <ISettings size={17} strokeWidth={1.7} />
          </button>
        </div>
      </div>

      <div
        className="flex-1 scroll-y px-4 pt-2 pb-24 max-w-4xl mx-auto w-full"
        style={{ paddingBottom: "calc(var(--sab, 0px) + 96px)" }}
      >
        {/* Apple Account 风格资料卡 */}
        <div className="ios-grouped a-rise">
          {user ? (
            <div className="p-4 flex items-center gap-3.5">
              <Avatar size={54} name={user.nickname} hue={350} />
              <div className="flex-1 min-w-0">
                <div className="text-[17px] font-bold tracking-[-0.015em] text-on truncate">{user.nickname}</div>
                <div className="text-[11.5px] text-mut mt-0.5 truncate">@{user.username} · ID {user.id}</div>
              </div>
              <button onClick={async () => { await logout(); }}
                className="w-9 h-9 rounded-full bg-s2 border border-line flex items-center justify-center text-mut hover:text-on pressable" aria-label="退出登录">
                <ILogout size={17} />
              </button>
            </div>
          ) : restPoolAvailable ? (
            <button onClick={() => setLoginOpen(true)}
              className="w-full text-left p-4 flex items-center gap-3.5 pressable hover:bg-hover transition-colors">
              <Avatar size={54} icon={<IUser size={24} />} hue={350} />
              <div className="flex-1 min-w-0">
                <div className="text-[17px] font-bold tracking-[-0.015em] text-on">未登录</div>
                <div className="text-[11.5px] text-mut mt-0.5 truncate">登录可同步云端收藏与追剧进度</div>
              </div>
              <span className="flex items-center gap-0.5 h-8 pl-3 pr-2 rounded-full bg-primary text-on-primary text-[11.5px] font-semibold shrink-0">
                登录<IChevR size={13} />
              </span>
            </button>
          ) : (
            <div className="p-4 flex items-center gap-3.5">
              <Avatar size={54} icon={<IUser size={24} />} hue={350} />
              <div className="flex-1 min-w-0">
                <div className="text-[17px] font-bold tracking-[-0.015em] text-on truncate">{sourceConfigured ? "本地片库" : "尚未导入数据源"}</div>
                <div className="text-[11.5px] text-mut mt-0.5 truncate">收藏、进度与历史仅保存在当前空间</div>
              </div>
              {!sourceConfigured && sourceProfileReady && (
                <button onClick={() => push({ kind: "settings" })} className="px-3.5 h-8 rounded-full bg-primary text-on-primary text-[11.5px] font-semibold shrink-0 pressable">去导入</button>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 divide-x divide-line bg-s2/40">
            <button type="button" onClick={() => { setTab("fav"); setFilter("all"); setEditMode(false); }} className="py-2.5 px-4 text-left hover:bg-hover transition-colors">
              <div className="text-[17px] font-bold text-on tabular-nums leading-tight">{user ? fmt(user.counts?.collect || favs.length) : favs.length}</div>
              <div className="text-[10.5px] text-mut mt-0.5">追剧收藏</div>
            </button>
            <button type="button" onClick={() => { setTab("history"); setFilter("all"); setEditMode(false); }} className="py-2.5 px-4 text-left hover:bg-hover transition-colors">
              <div className="text-[17px] font-bold text-on tabular-nums leading-tight">{history.length}</div>
              <div className="text-[10.5px] text-mut mt-0.5">观看历史</div>
            </button>
          </div>
        </div>

        {/* Tab 栏 + 管理/清空历史 */}
        <div className="flex items-center justify-between mt-4 gap-2">
          <SegmentedControl
            className="flex-1"
            ariaLabel="个人媒体库分类"
            value={tab}
            onChange={(k) => {
              if (tab !== k) {
                setTab(k);
                setFilter("all");
                setEditMode(false);
              }
            }}
            options={[{ value: "fav", label: "我的收藏" }, { value: "history", label: "观看历史" }]}
          />
          {isMobile && ids.length > 0 && (
            <button
              type="button"
              onClick={() => setEditMode((v) => !v)}
              className={`px-3 h-8 rounded-[10px] text-[11.5px] font-semibold pressable transition-colors shrink-0 ${
                editMode ? "bg-primary text-on-primary" : "bg-s2 text-mut hover:text-on"
              }`}
            >
              {editMode ? "完成" : "管理"}
            </button>
          )}
          {tab === "history" && history.length > 0 && (
            <button
              type="button"
              onClick={() => setConfirmClearOpen(true)}
              className="px-3 h-8 rounded-[10px] bg-s2 text-[11.5px] text-mut hover:text-danger pressable transition-colors shrink-0 flex items-center gap-1"
              title="清空观看历史"
            >
              <ITrash size={12} />
              <span>清空</span>
            </button>
          )}
        </div>

        {/* 本地过滤胶囊 + 标题筛选框 */}
        {ids.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              {([["all", "全部"], ["watching", "追剧中"], ["finished", "已看完"]] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setFilter(k)}
                  className={`px-3 h-7 rounded-full text-[11px] font-semibold transition-colors pressable ${
                    filter === k
                      ? "bg-sec text-primary border"
                      : "bg-s2 text-mut border border-line hover:text-on"
                  }`}
                  style={filter === k ? { borderColor: "var(--p-glow)" } : undefined}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="flex-1 min-w-[150px] flex items-center gap-1.5 h-8 px-2.5 rounded-[9px] bg-s2">
              <input
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="筛选剧名或标签…"
                aria-label="筛选剧名或标签"
                className="flex-1 min-w-0 bg-transparent text-[11.5px] text-on placeholder-dim outline-none"
              />
              {keyword && (
                <button
                  type="button"
                  onClick={() => setKeyword("")}
                  aria-label="清除筛选"
                  className="text-dim hover:text-on"
                >
                  <IClose size={11} />
                </button>
              )}
            </div>
          </div>
        )}

        <div className="mt-3">
          {loading && !orderedCards.length ? (
            <div className={`grid ${wide ? "grid-cols-4 sm:grid-cols-5" : "grid-cols-3"} gap-2.5`}>
              {Array.from({ length: Math.min(Math.max(ids.length, 3), wide ? 10 : 6) }).map((_, i) => (
                <div key={i} className="w-full">
                  <div className="w-full aspect-[3/4] rounded-[14px] shimmer border border-line" />
                  <div className="pt-1.5 px-0.5">
                    <div className="w-4/5 h-3 shimmer rounded-md mb-1" />
                    <div className="w-1/2 h-2.5 shimmer rounded-md opacity-75" />
                  </div>
                </div>
              ))}
            </div>
          ) : filteredCards.length ? (
            <div className={`grid ${wide ? "grid-cols-4 sm:grid-cols-5" : "grid-cols-3"} gap-2.5`}>
              {filteredCards.map((c) => (
                <ProfileCard
                  key={c.id}
                  detail={c}
                  progress={getProgress(c.id)}
                  tab={tab}
                  showRemove={editMode}
                  onOpen={() => (isMobile && editMode ? setActionItem(c) : openCard(c))}
                  onLongAction={() => setActionItem(c)}
                  onQuickRemove={() => removeEntry(c)}
                />
              ))}
            </div>
          ) : ids.length > 0 && orderedCards.length > 0 ? (
            <div className="-my-5">
              <Empty
                icon={<IClock size={24} />}
                title="没有匹配的剧集"
                sub="调整筛选条件或清空关键词试试"
                action="重置筛选"
                onAction={() => { setFilter("all"); setKeyword(""); }}
              />
            </div>
          ) : sourceConfigured && ids.length > 0 && orderedCards.length === 0 ? (
            <div className="-my-5">
              <Empty
                icon={tab === "fav" ? <IStar size={24} /> : <IClock size={24} />}
                title="剧集详情加载失败"
                sub={`本地已保存 ${ids.length} 条记录，请检查网络或线路后重试`}
                action="重试"
                onAction={() => setReloadTick((n) => n + 1)}
              />
            </div>
          ) : (
            <div className="-my-5">
              <Empty icon={tab === "fav" ? <IStar size={24} /> : <IClock size={24} />}
                title={!sourceConfigured ? "尚未导入数据源" : tab === "fav" ? "还没有收藏" : "还没有观看记录"}
                sub={!sourceConfigured ? "导入数据源后即可查看当前空间的收藏与进度" : tab === "fav" ? "在剧集页点收藏，之后就能在这里找到" : "看过的剧集会出现在这里"}
                action={sourceConfigured ? "去逛逛" : "去导入"}
                onAction={() => push(sourceConfigured ? { kind: "ranks" } : { kind: "settings" })} />
            </div>
          )}
        </div>

        <div className="text-center text-[10px] text-dim mt-4">
          GuoPlay {APP_VERSION} · {platform === "android" ? "Android" : platform === "ios" ? "iOS" : platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} 客户端
        </div>
      </div>

      {/* 应用内确认清空历史 Modal（替代原生 window.confirm） */}
      <Modal open={confirmClearOpen} onClose={() => setConfirmClearOpen(false)} width={330}>
        <div className="p-5">
          <div className="text-[15px] font-bold text-on">清空观看历史</div>
          <p className="text-[12px] text-mut leading-relaxed mt-2">
            确定清空全部 {history.length} 条本地观看进度记录吗？清空后无法撤销，追剧收藏与跳过规则仍会保留。
          </p>
          <div className="flex gap-2 mt-5">
            <button
              type="button"
              onClick={() => setConfirmClearOpen(false)}
              className="flex-1 h-9 rounded-(--r-ctl) bg-s3 border border-line text-[12.5px] text-on pressable"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => {
                clearHistory();
                setConfirmClearOpen(false);
                toast("观看历史已清空", "ok");
              }}
              className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12.5px] font-bold text-on-primary pressable"
            >
              确定清空
            </button>
          </div>
        </div>
      </Modal>

      {/* 长按单条管理 Modal */}
      <Modal open={!!actionItem} onClose={() => setActionItem(null)} width={320}>
        {actionItem && (
          <div className="p-5">
            <div className="text-[14.5px] font-bold text-on clamp-2">{actionItem.title}</div>
            {(() => {
              const p = getProgress(actionItem.id);
              return p ? (
                <div className="text-[11.5px] text-mut mt-1 tabular-nums">
                  上次看到 第 {p.ep} 集{p.t > 0 ? ` · ${fmtTime(p.t)}` : ""}
                </div>
              ) : null;
            })()}
            <div className="flex flex-col gap-2 mt-4">
              <button
                type="button"
                onClick={() => {
                  const target = actionItem;
                  setActionItem(null);
                  openCard(target);
                }}
                className="w-full h-9 rounded-(--r-ctl) bg-primary text-on-primary text-[12.5px] font-bold flex items-center justify-center gap-1.5 pressable"
              >
                <IPlayF size={13} />
                <span>继续观看</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = actionItem;
                  setActionItem(null);
                  removeEntry(target);
                }}
                className="w-full h-9 rounded-(--r-ctl) bg-s3 border border-line text-danger text-[12.5px] font-semibold flex items-center justify-center gap-1.5 pressable"
              >
                <ITrash size={13} />
                <span>{tab === "fav" ? "移出我的收藏" : "删除此条历史"}</span>
              </button>
              <button
                type="button"
                onClick={() => setActionItem(null)}
                className="w-full h-9 rounded-(--r-ctl) bg-s1 border border-line text-mut text-[12px] pressable"
              >
                取消
              </button>
            </div>
          </div>
        )}
      </Modal>
      <SpaceSwitchModal open={spaceOpen} onClose={() => setSpaceOpen(false)} />
    </div>
  );
}
