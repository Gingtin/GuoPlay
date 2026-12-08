import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useStoreFields, type Tab } from "../store";
import { APP_VERSION } from "../api";
import { Avatar } from "./ui";
import SpaceSwitchModal from "./SpaceSwitchModal";
import {
  IClose, IGrid, IGridF, IHome, IHomeF, IMinus, ILockF, IMoon, IRestore, ISearch, ISettings, ISidebar,
  ISquare, ISun, IUser, IUserF, Logo,
} from "../icons";

const appWindow = () => getCurrentWindow();

export function DesktopTitleBar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const { theme, setTheme, platform, sourceProfile, activeSpaceId } = useStoreFields(
    "theme", "setTheme", "platform", "sourceProfile", "activeSpaceId",
  );
  const [spaceOpen, setSpaceOpen] = useState(false);
  const [maxed, setMaxed] = useState(false);
  const [nativeFs, setNativeFs] = useState(false);
  const activeSpace = sourceProfile?.spaces.find((s) => s.id === activeSpaceId);

  useEffect(() => {
    let disposed = false;
    let un: (() => void) | undefined;
    const sync = () => {
      appWindow().isMaximized().then((v) => { if (!disposed) setMaxed(v); }).catch(() => {});
      appWindow().isFullscreen().then((v) => { if (!disposed) setNativeFs(v); }).catch(() => {});
    };
    sync();
    appWindow().onResized(sync)
      .then((f: () => void) => {
        if (disposed) f();
        else un = f;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      un?.();
    };
  }, []);

  return (
    <>
      <header className={`win-titlebar ${nativeFs ? "is-native-fs" : ""}`} data-tauri-drag-region
        onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest("button")) appWindow().toggleMaximize().catch(() => {}); }}>
        <div className="win-wordmark" data-tauri-drag-region>
          <Logo size={24} />
          <span className="tracking-[-0.02em]">Guo<span className="win-wordmark-light">Play</span></span>
        </div>
        <button className="win-caption-tool" aria-label={collapsed ? "展开侧栏" : "收起侧栏"} title={`${collapsed ? "展开侧栏" : "收起侧栏"} (${platform === "macos" ? "⌘\\" : "Ctrl+\\"})`} onClick={onToggle}>
          <ISidebar size={17} strokeWidth={1.7} />
        </button>
        <div className="win-drag-region" data-tauri-drag-region />
        {sourceProfile?.configured && (
          <button
            className="h-7 px-2.5 mr-1 rounded-full bg-s1 border border-line text-[11.5px] font-medium text-on hover:bg-s3 elev-1 flex items-center gap-1.5 pressable"
            aria-label="切换空间"
            onClick={() => setSpaceOpen(true)}
            title="切换空间"
          >
            {activeSpace?.locked && <ILockF size={11} className="text-primary" />}
            <span>{activeSpace?.name || "默认片库"}</span>
          </button>
        )}
        <button
          className="win-caption-tool"
          aria-label={theme === "dark" ? "切换外观（当前深色）" : theme === "light" ? "切换外观（当前浅色）" : "切换外观（当前纯黑）"}
          title={theme === "dark" ? "外观：深色（点击切至浅色）" : theme === "light" ? "外观：浅色（点击切至纯黑）" : "外观：纯黑（点击切至深色）"}
          onClick={() => setTheme(theme === "dark" ? "light" : theme === "light" ? "amoled" : "dark")}>
          {theme === "light" ? <ISun size={17} strokeWidth={1.7} /> : <IMoon size={17} strokeWidth={1.7} className={theme === "amoled" ? "text-primary" : ""} />}
        </button>
        {platform !== "macos" && (
          <div className="win-caption-buttons">
            <button aria-label="最小化" onClick={() => appWindow().minimize().catch(() => {})}><IMinus size={15} strokeWidth={1.5} /></button>
            <button aria-label={maxed ? "还原" : "最大化"} onClick={() => appWindow().toggleMaximize().catch(() => {})}>
              {maxed ? <IRestore size={14} strokeWidth={1.5} /> : <ISquare size={14} strokeWidth={1.5} />}
            </button>
            <button className="win-close" aria-label="关闭" onClick={() => appWindow().close().catch(() => {})}><IClose size={16} strokeWidth={1.5} /></button>
          </div>
        )}
      </header>
      <SpaceSwitchModal open={spaceOpen} onClose={() => setSpaceOpen(false)} />
    </>
  );
}

export function DesktopRail({ collapsed }: { collapsed: boolean }) {
  const { tab, setTab, user, setLoginOpen, push, platform, stack, restPoolAvailable } = useStoreFields(
    "tab", "setTab", "user", "setLoginOpen", "push", "platform", "stack", "restPoolAvailable",
  );
  const top = stack[stack.length - 1];
  const railPage: "settings" | null = top?.kind === "settings" ? "settings" : null;
  const onTab = (key: Tab) => !railPage && tab === key;
  const items: { key: Tab; label: string; Icon: typeof IHome; Filled: typeof IHomeF }[] = [
    { key: "home", label: "首页", Icon: IHome, Filled: IHomeF },
    { key: "category", label: "分类", Icon: IGrid, Filled: IGridF },
    { key: "profile", label: "我的", Icon: IUser, Filled: IUserF },
  ];
  return (
    <nav className={`win-sidebar ${collapsed ? "is-compact" : ""}`} aria-label="主导航">
      <div className="win-sidebar-inner">
        <button className={`win-search-launch ${onTab("search") ? "is-selected" : ""}`}
          onClick={() => { setTab("search"); window.dispatchEvent(new CustomEvent("guoplay:focus-search")); }} aria-label="搜索">
          <ISearch size={17} strokeWidth={1.75} />
          <span className="win-nav-copy">搜索片名、标签</span>
          <kbd className="win-nav-key">{platform === "macos" ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        <div className="win-nav-items">
          <div className="win-nav-section">探索</div>
          {items.map(({ key, label, Icon, Filled }) => (
            <button key={key} aria-current={onTab(key) ? "page" : undefined}
              className={`win-nav-item ${onTab(key) ? "is-selected" : ""}`}
              onClick={() => setTab(key)}>
              <span className="win-nav-symbol">{onTab(key) ? <Filled size={19} /> : <Icon size={19} strokeWidth={1.75} />}</span>
              <span className="win-nav-copy">{label}</span>
            </button>
          ))}
          <button className={`win-nav-item ${railPage === "settings" ? "is-selected" : ""}`}
            aria-current={railPage === "settings" ? "page" : undefined}
            title={`设置 (${platform === "macos" ? "⌘," : "Ctrl+,"})`}
            onClick={() => { if (railPage !== "settings") push({ kind: "settings" }); }}>
            <span className="win-nav-symbol"><ISettings size={19} strokeWidth={1.75} /></span>
            <span className="win-nav-copy">设置</span>
          </button>
        </div>
        <div className="win-sidebar-bottom">
          <button className={`win-account ${!restPoolAvailable ? "is-local" : ""}`} onClick={() => { setTab("profile"); if (restPoolAvailable && !user) setLoginOpen(true); }}>
            <Avatar size={34} hue={220} name={user?.nickname} icon={user ? undefined : <IUser size={17} />} />
            <span className="win-account-copy">
              <strong>{restPoolAvailable ? user?.nickname || "登录 GuoPlay" : "本地片库"}</strong>
              <small>{restPoolAvailable ? user ? "你的精彩，都在这里" : "留住每一次心动" : "收藏与进度按空间保存"}</small>
            </span>
          </button>
          <span className="win-sidebar-version">GuoPlay for {platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} {APP_VERSION}</span>
        </div>
      </div>
    </nav>
  );
}
