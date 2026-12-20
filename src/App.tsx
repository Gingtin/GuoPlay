import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore, useStoreFields, type FeedContext, type Page, type Tab } from "./store";
import { isMobile, selfTest } from "./api";
import { fetchFeedPage } from "./queries";
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { hasOpenOverlay, runBack } from "./back";
import Home from "./pages/Home";
import Feed from "./components/Feed";
import LoginModal from "./components/LoginModal";
import { ToastHost } from "./components/ui";
import { DesktopRail, DesktopTitleBar } from "./components/DesktopChrome";
import ResizeHandles from "./components/ResizeHandles";
import { tracePlayback } from "./playbackDiagnostics";
import { IGrid, IGridF, IHome, IHomeF, IUser, IUserF } from "./icons";

/* 路由级 React.lazy 动态拆包，减小初始包体积与解析执行耗时 */
const Search = lazy(() => import("./pages/Search"));
const RankPage = lazy(() => import("./pages/Search").then((m) => ({ default: m.RankPage })));
const Category = lazy(() => import("./pages/Category"));
const ChannelPage = lazy(() => import("./pages/Category").then((m) => ({ default: m.ChannelPage })));
const Profile = lazy(() => import("./pages/Profile"));
const SettingsPage = lazy(() => import("./pages/Settings"));
const PostsPage = lazy(() => import("./pages/Posts").then((m) => ({ default: m.PostsPage })));
const PostDetail = lazy(() => import("./pages/Posts").then((m) => ({ default: m.PostDetail })));

const PageFallback = () => (
  <div className="absolute inset-0 flex items-center justify-center bg-bg">
    <div className="w-8 h-8 spinner" />
  </div>
);

/* ============ 底部标签栏（Android / Mobile）—— 简洁影院三栏导航 ============ */
function TabBar() {
  const { tab, setTab } = useStoreFields("tab", "setTab");
  const items: { k: Tab; label: string; icon: (on: boolean) => React.ReactNode }[] = [
    { k: "home", label: "首页", icon: (on) => on ? <IHomeF size={22} /> : <IHome size={22} strokeWidth={1.8} /> },
    { k: "category", label: "分类", icon: (on) => on ? <IGridF size={21} /> : <IGrid size={21} strokeWidth={1.8} /> },
    { k: "profile", label: "我的", icon: (on) => on ? <IUserF size={22} /> : <IUser size={22} strokeWidth={1.8} /> },
  ];

  return (
    <nav
      className="hg-tabbar apple-glass-chrome absolute bottom-0 inset-x-0 z-30 select-none border-t border-line transition-colors duration-300"
      style={{
        paddingBottom: "var(--sab, 0px)",
      }}>
      <div className="w-full max-w-[560px] mx-auto h-[56px] flex items-center px-4">
        {items.map(({ k, label, icon }) => {
          const on = tab === k;
          const color = on ? "var(--p-primary)" : "var(--p-mut)";
          return (
            <button
              key={k}
              onClick={() => setTab(k)}
              className="flex-1 h-full flex flex-col items-center justify-center gap-0.5 pressable relative">
              <span
                className="transition-transform duration-200 flex items-center justify-center"
                style={{
                  color,
                  transform: on ? "scale(1.06)" : "scale(1)",
                }}>
                {icon(on)}
              </span>
              <span
                className="text-[10.5px] leading-tight tracking-[-0.01em] transition-colors duration-200"
                style={{
                  fontWeight: on ? 600 : 500,
                  color: on ? "var(--p-primary)" : "var(--p-mut)",
                }}>
                {label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

/* ============ 堆栈播放流（支持无限向下续刷，杜绝死局卡死） ============ */
function StackFeedPage({
  page,
  onBack,
  top,
  bottomInset,
}: {
  page: FeedContext;
  onBack: () => void;
  top: boolean;
  bottomInset: number;
}) {
  const [videoIds, setVideoIds] = useState<number[]>(page.videoIds);
  const [hasMore, setHasMore] = useState(true);
  const pageRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const initialId = page.videoIds[page.index];
  const savedProgress =
    page.startEp === undefined && page.startTime === undefined && initialId
      ? useStore.getState().getProgress(initialId)
      : undefined;

  const handleNearEnd = useCallback(async () => {
    if (loadingMoreRef.current || !hasMore) return;
    loadingMoreRef.current = true;
    try {
      const nextPage = pageRef.current + 1;
      const res = await fetchFeedPage(nextPage, 10);
      if (!mountedRef.current) return;
      const items = res?.items || [];
      if (items.length) {
        pageRef.current = nextPage;
        setVideoIds((prev) => {
          const seen = new Set(prev);
          const fresh = items.map((x) => x.id).filter((id) => !seen.has(id));
          return fresh.length ? [...prev, ...fresh] : prev;
        });
      } else {
        setHasMore(false);
      }
    } catch {
      /* 静默失败 */
    } finally {
      loadingMoreRef.current = false;
    }
  }, [hasMore]);

  return (
    <Feed
      videoIds={videoIds}
      startIndex={page.index}
      title={page.title}
      kind={page.feedKind || "video"}
      startEp={page.startEp ?? savedProgress?.ep}
      startTime={page.startTime ?? savedProgress?.t}
      mode="context"
      active={top}
      bottomInset={bottomInset}
      onBack={onBack}
      onNearEnd={handleNearEnd}
    />
  );
}

/* ============ 堆栈页面 ============ */
function StackPage({ page, onBack, wide, top, bottomInset }: {
  page: Page; onBack: () => void; wide: boolean; top: boolean; bottomInset: number;
}) {
  return (
    <Suspense fallback={<PageFallback />}>
      {page.kind === "feed" && (
        <StackFeedPage page={page} onBack={onBack} top={top} bottomInset={bottomInset} />
      )}
      {page.kind === "channel" && <ChannelPage cate={page.cate} name={page.name} onBack={onBack} wide={wide} />}
      {page.kind === "ranks" && <RankPage onBack={onBack} wide={wide} />}
      {page.kind === "settings" && <SettingsPage onBack={onBack} wide={wide} />}
      {page.kind === "posts" && <PostsPage onBack={onBack} wide={wide} />}
      {page.kind === "post" && <PostDetail id={page.id} onBack={onBack} active={top} />}
    </Suspense>
  );
}

/* ============ 全局快捷键 & 宽度监听 ============ */
function useWideContainer(ref: React.RefObject<HTMLDivElement | null>, initialWide: boolean): boolean {
  const [wide, setWide] = useState(initialWide);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWide(el.clientWidth > 640));
    ro.observe(el);
    setWide(el.clientWidth > 640);
    return () => ro.disconnect();
  }, [ref]);
  return wide;
}

function useGlobalShortcuts(onToggleSidebar?: () => void) {
  const { stack, pop, push, loginOpen, setLoginOpen, setTab, platform, theater } = useStoreFields(
    "stack", "pop", "push", "loginOpen", "setLoginOpen", "setTab", "platform", "theater",
  );
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      const isMac = platform === "macos";
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const lower = e.key.toLowerCase();

      if (mod && !e.altKey) {
        if (hasOpenOverlay() || loginOpen) return;
        if (lower === "k") {
          e.preventDefault();
          setTab("search");
          window.dispatchEvent(new CustomEvent("guoplay:focus-search"));
          return;
        }
        if (e.key === ",") {
          e.preventDefault();
          if (stack[stack.length - 1]?.kind !== "settings") push({ kind: "settings" });
          return;
        }
        if ((e.key === "\\" || lower === "b") && onToggleSidebar && !theater) {
          e.preventDefault();
          onToggleSidebar();
          return;
        }
        if (["1", "2", "3"].includes(e.key) && !e.repeat) {
          e.preventDefault();
          setTab((["home", "category", "profile"] as Tab[])[Number(e.key) - 1]);
          return;
        }
      }

      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) {
        if (e.key === "Escape") t.blur();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Escape") {
        if (runBack()) { e.preventDefault(); return; }
        if (loginOpen) { e.preventDefault(); setLoginOpen(false); return; }
        if (stack.length) { e.preventDefault(); pop(); }
        return;
      }
      if (hasOpenOverlay() || loginOpen || stack.length > 0) return;
      if (e.key === "/") {
        e.preventDefault();
        setTab("search");
        window.dispatchEvent(new CustomEvent("guoplay:focus-search"));
        return;
      }
      if (["1", "2", "3"].includes(e.key) && !e.repeat) {
        setTab((["home", "category", "profile"] as Tab[])[Number(e.key) - 1]);
      }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [stack, pop, push, setTab, loginOpen, setLoginOpen, platform, theater, onToggleSidebar]);
}

/* ============ 应用主体 ============ */
function AppBody() {
  const { platform, tab, stack, pop, loginOpen, fs, clean, activeSpaceId, sourceConfigured } = useStoreFields("platform", "tab", "stack", "pop", "loginOpen", "fs", "clean", "activeSpaceId", "sourceConfigured");
  const isMobile = platform === "android" || platform === "ios";
  const mainRef = useRef<HTMLDivElement>(null);
  const wide = useWideContainer(mainRef, !isMobile);

  useGlobalShortcuts();

  const vis = (k: Tab) => (tab === k ? "absolute inset-0" : "absolute inset-0 invisible pointer-events-none");
  const pageActive = stack.length === 0 && !loginOpen && sourceConfigured;
  const bottomInset = isMobile ? (fs || clean ? 0 : 60) : 14;
  /* 栈页（从搜索/分类/我的进入的播放页、图文页）没有底栏，
     底部只让出安全区。之前多留了 20px，视频底边会露出一条
     「底栏」似的窄缝（底部的压暗渐变到不了屏幕最底）。 */
  const stackInset = isMobile ? 0 : 14;

  return (
    <div key={activeSpaceId} className="absolute inset-0 flex bg-canvas">
      {!isMobile && <DesktopRail collapsed={false} />}
      <div ref={mainRef} className="relative flex-1 min-w-0 overflow-hidden win-main">
        <div className={vis("home")}><Home active={pageActive && tab === "home"} bottomInset={bottomInset} wide={wide} /></div>
        <div className={vis("search")}><Suspense fallback={<PageFallback />}><Search active={pageActive && tab === "search"} wide={wide} /></Suspense></div>
        <div className={vis("category")}><Suspense fallback={<PageFallback />}><Category wide={wide} active={pageActive && tab === "category"} /></Suspense></div>
        <div className={vis("profile")}><Suspense fallback={<PageFallback />}><Profile wide={wide} /></Suspense></div>

        {stack.map((p, i) => (
          <div key={p.key} className="absolute inset-0 z-30 bg-bg a-page-in" style={{ boxShadow: "var(--p-shadow-lg)" }}>
            <StackPage page={p} onBack={pop} wide={wide} top={i === stack.length - 1} bottomInset={stackInset} />
          </div>
        ))}

        {isMobile && !fs && !clean && stack.length === 0 && <TabBar />}
      </div>
    </div>
  );
}

/* ============ 桌面窗口壳（Windows / macOS）============ */
function DesktopShell() {
  const [collapsed, setCollapsed] = useState(false);
  const { theater, platform } = useStoreFields("theater", "platform");
  const toggleSidebar = useCallback(() => setCollapsed((c) => !c), []);
  return (
    <div className={`absolute inset-0 flex flex-col bg-canvas win-root plat-${platform}`}>
      <DesktopTitleBar collapsed={collapsed} onToggle={toggleSidebar} />
      <div className="relative flex-1 min-h-0">
        <ShellInner collapsed={collapsed || theater} theater={theater} onToggleSidebar={toggleSidebar} />
      </div>
      {/* 边缘缩放热区只对无边框窗口（Windows）有效，macOS 走原生窗口边框 */}
      {platform === "windows" && <ResizeHandles />}
    </div>
  );
}

function ShellInner({ collapsed, theater, onToggleSidebar }: { collapsed: boolean; theater: boolean; onToggleSidebar: () => void }) {
  const { stack, pop, loginOpen, tab, activeSpaceId, sourceConfigured } = useStoreFields("stack", "pop", "loginOpen", "tab", "activeSpaceId", "sourceConfigured");
  const mainRef = useRef<HTMLDivElement>(null);
  const wide = useWideContainer(mainRef, true);

  useGlobalShortcuts(onToggleSidebar);

  const vis = (k: Tab) => (tab === k ? "absolute inset-0" : "absolute inset-0 invisible pointer-events-none");
  const pageActive = stack.length === 0 && !loginOpen && sourceConfigured;

  return (
    <div key={activeSpaceId} className="absolute inset-0 flex bg-canvas">
      {!theater && <DesktopRail collapsed={collapsed} />}
      <div ref={mainRef} className={`relative flex-1 min-w-0 overflow-hidden win-main ${theater ? "is-theater-main" : ""}`}>
        <div className={vis("home")}><Home active={pageActive && tab === "home"} bottomInset={14} wide={wide} /></div>
        <div className={vis("search")}><Suspense fallback={<PageFallback />}><Search active={pageActive && tab === "search"} wide={wide} /></Suspense></div>
        <div className={vis("category")}><Suspense fallback={<PageFallback />}><Category wide={wide} active={pageActive && tab === "category"} /></Suspense></div>
        <div className={vis("profile")}><Suspense fallback={<PageFallback />}><Profile wide={wide} /></Suspense></div>
        {stack.map((p, i) => (
          <div key={p.key} className="absolute inset-0 z-30 bg-bg win-page-in" style={{ boxShadow: "var(--p-shadow-lg)" }}>
            <StackPage page={p} onBack={pop} wide={wide} top={i === stack.length - 1} bottomInset={14} />
          </div>
        ))}
      </div>
    </div>
  );
}

/* ============ 移动端（无壳） ============ */
function MobileShell() {
  return (
    <div className="absolute inset-0 flex flex-col bg-canvas">
      <div className="relative flex-1 min-h-0">
        <AppBody />
      </div>
    </div>
  );
}

/* ============ 入口 ============ */
export default function App() {
  const { platform, loginOpen, setLoginOpen, tab, setTab, stack, pop, fs, setFs, clean, setClean, toast } = useStoreFields("platform", "loginOpen", "setLoginOpen", "tab", "setTab", "stack", "pop", "fs", "setFs", "clean", "setClean", "toast");
  const lastBackRef = useRef(0);

  useEffect(() => {
    tracePlayback("navigation.change", { tab, stack: stack.map(p => ({ page: p.kind, key: p.key })), login_open: loginOpen });
  }, [tab, stack, loginOpen]);

  /* —— 安卓硬件返回键 ——
     层级：临时面板/全屏/清屏拦截 → 全屏 → 清屏 → 登录框 → 页面栈 → 回首页 → 双击确认退出应用。 */
  const backRef = useRef<() => void>(() => {});
  backRef.current = () => {
    if (runBack()) return;
    if (fs) { setFs(false); return; }
    if (clean) { setClean(false); return; }
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
    if (loginOpen) { setLoginOpen(false); return; }
    if (stack.length) { pop(); return; }
    if (tab !== "home") { setTab("home"); return; }

    // 在首页且无其他弹窗时：双击返回键退出应用，防止边缘防误触直接闪退到桌面
    const now = Date.now();
    if (now - lastBackRef.current < 2000) {
      invoke("plugin:app|exit", { code: 0 }).catch(() => {});
    } else {
      lastBackRef.current = now;
      toast("再按一次退出果果播放器", "info");
    }
  };

  useEffect(() => {
    if (platform !== "android") return undefined;
    let disposed = false;
    let handle: { unregister: () => Promise<void> } | null = null;
    addPluginListener("app", "back-button", () => backRef.current())
      .then((l) => { if (disposed) l.unregister().catch(() => {}); else handle = l; })
      .catch(() => { /* 非安卓宿主忽略 */ });
    return () => {
      disposed = true;
      handle?.unregister().catch(() => {});
    };
  }, [platform]);

  useEffect(() => {
    const prevent = (e: Event) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      e.preventDefault();
    };
    document.addEventListener("contextmenu", prevent);
    return () => document.removeEventListener("contextmenu", prevent);
  }, []);

  useEffect(() => {
    if (!import.meta.env.DEV || !useStore.getState().sourceConfigured) return;
    const t = window.setTimeout(() => {
      if (!useStore.getState().sourceConfigured) return;
      selfTest().then((r) => { invoke("debug_log", { msg: r }).catch(() => {}); }).catch(() => {});
    }, 2500);
    return () => window.clearTimeout(t);
  }, []);

  return (
    <>
      {isMobile ? <MobileShell /> : <DesktopShell />}
      <LoginModal />
      <ToastHost />

    </>
  );
}
