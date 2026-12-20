import { useEffect, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, APP_VERSION, hostOf, logLine, platform, type CacheStats, type SourceProfileSpace, type UpdateInfo } from "../api";
import { useStore } from "../store";
import { Modal, SegmentedControl, Toggle } from "../components/ui";
import SpaceSwitchModal from "../components/SpaceSwitchModal";
import LinePicker from "../components/LinePicker";
import { copyPlaybackLog, initPlaybackLog, setPlaybackLog, usePlaybackLog } from "../playbackDiagnostics";
import { IAmbient, IBack, IBoltF, IBroom, ICheck, IChevR, IClock, ICpu, IDownload, IFileText, IGrid, IInfo, ILink, ILockF, IMoon, IPlayF, IRefresh, IStarF, ISun, IVolMute } from "../icons";

function fmtBytes(bytes: number): string {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function SettingsSection({ title, footer, children }: { title: string; footer?: string; children: ReactNode }) {
  return (
    <section className="mt-5 first:mt-3">
      <div className="text-[11.5px] font-medium text-mut tracking-[0.01em] px-3.5 mb-1.5">{title}</div>
      <div className="ios-grouped">{children}</div>
      {footer && <p className="text-[11px] text-dim leading-relaxed px-3.5 mt-1.5">{footer}</p>}
    </section>
  );
}

const BADGE_BG = {
  indigo: "linear-gradient(180deg, #5E5CE6 0%, #4845C7 100%)",
  pink:   "linear-gradient(180deg, #FF375F 0%, #D92349 100%)",
  blue:   "linear-gradient(180deg, #0A84FF 0%, #0066D6 100%)",
  purple: "linear-gradient(180deg, #BF5AF2 0%, #9E3CD1 100%)",
  amber:  "linear-gradient(180deg, #FF9F0A 0%, #D97E00 100%)",
  green:  "linear-gradient(180deg, #30D158 0%, #24A845 100%)",
  teal:   "linear-gradient(180deg, #64D2FF 0%, #32ADE6 100%)",
  gray:   "linear-gradient(180deg, #636366 0%, #48484A 100%)",
} as const;

function RowIcon({ tone, children }: { tone: keyof typeof BADGE_BG; children: ReactNode }) {
  return <span className="ios-badge" style={{ background: BADGE_BG[tone] }}>{children}</span>;
}

/* 独立设置页：数据源 / 线路 / 空间 / 外观 / 播放 / 本地数据 / 网络诊断 / 关于 */
export default function Settings({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const {
    theme, setTheme, favs, history, muteOnStartup, setMuteOnStartup,
    strictSecurity, strictSecurityReady, securityPending, cliRelaxed, setStrictSecurity, toast,
    autoNext, setAutoNext, screenDim, setScreenDim, sleepTimerMinutes, sleepTimerDeadline, setSleepTimer,
    exportUserData, importUserData, lineBase, syncActiveLine, playbackRate,
    sourceProfile, importSourceProfile: importProfileAction, setSpacePin, activeSpaceId, restPoolAvailable,
  } = useStore(
    useShallow((s) => ({
      theme: s.theme,
      setTheme: s.setTheme,
      favs: s.favs,
      history: s.history,
      muteOnStartup: s.muteOnStartup,
      setMuteOnStartup: s.setMuteOnStartup,
      strictSecurity: s.strictSecurity,
      strictSecurityReady: s.strictSecurityReady,
      securityPending: s.securityPending,
      cliRelaxed: s.cliRelaxed,
      setStrictSecurity: s.setStrictSecurity,
      toast: s.toast,
      autoNext: s.autoNext,
      setAutoNext: s.setAutoNext,
      screenDim: s.screenDim,
      setScreenDim: s.setScreenDim,
      sleepTimerMinutes: s.sleepTimerMinutes,
      sleepTimerDeadline: s.sleepTimerDeadline,
      setSleepTimer: s.setSleepTimer,
      exportUserData: s.exportUserData,
      importUserData: s.importUserData,
      lineBase: s.lineBase,
      syncActiveLine: s.syncActiveLine,
      playbackRate: s.playbackRate,
      sourceProfile: s.sourceProfile,
      importSourceProfile: s.importSourceProfile,
      setSpacePin: s.setSpacePin,
      activeSpaceId: s.activeSpaceId,
      restPoolAvailable: s.restPoolAvailable,
    })),
  );

  const [about, setAbout] = useState(false);
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagText, setDiagText] = useState<string | null>(null);
  const [, setSleepTick] = useState(0);

  useEffect(() => {
    if (sleepTimerDeadline === null) return undefined;
    const id = window.setInterval(() => setSleepTick((n) => n + 1), 30000);
    return () => window.clearInterval(id);
  }, [sleepTimerDeadline]);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearingScope, setClearingScope] = useState<string | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsErr, setStatsErr] = useState("");
  const [exportOpen, setExportOpen] = useState(false);
  const [exportJson, setExportJson] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importFileName, setImportFileName] = useState("");
  const [importReading, setImportReading] = useState(false);
  const [importErr, setImportErr] = useState("");
  const [lineOpen, setLineOpen] = useState(false);
  const [spaceModal, setSpaceModal] = useState<{ id: string; intent: "switch" | "setpin" } | null>(null);
  const [pinModalSpace, setPinModalSpace] = useState<SourceProfileSpace | null>(null);
  const [currentPinInput, setCurrentPinInput] = useState("");
  const [newPinInput, setNewPinInput] = useState("");
  const [confirmPinInput, setConfirmPinInput] = useState("");
  const [pinBusy, setPinBusy] = useState(false);
  const [pinErr, setPinErr] = useState("");
  const [sourceOpen, setSourceOpen] = useState(false);
  const [sourceText, setSourceText] = useState("");
  const [sourceFileName, setSourceFileName] = useState("");
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceReading, setSourceReading] = useState(false);
  const [sourceErr, setSourceErr] = useState("");
  const [checking, setChecking] = useState(false);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const playbackLog = usePlaybackLog();
  const [copyingLog, setCopyingLog] = useState(false);
  const activeSpace = sourceProfile?.spaces.find((space) => space.id === activeSpaceId);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const readLine = () => {
    if (!restPoolAvailable && !sourceProfile?.configured) return;
    api.lineState()
      .then((s) => { if (mountedRef.current && s.base) syncActiveLine(s.base, { clearCaches: false }); })
      .catch(() => {});
  };
  useEffect(readLine, [syncActiveLine, restPoolAvailable, sourceProfile?.configured]);
  useEffect(() => { void initPlaybackLog(); }, []);

  const loadCacheStats = async () => {
    setStatsLoading(true);
    setStatsErr("");
    try {
      const s = await api.cacheStats();
      setCacheStats(s);
    } catch (e) {
      setStatsErr((e as Error).message || "暂无法读取缓存占用");
    } finally {
      setStatsLoading(false);
    }
  };

  useEffect(() => {
    if (clearOpen) void loadCacheStats();
  }, [clearOpen]);

  const runClearScope = async (scope: "all" | "images" | "media" | "logs", label: string) => {
    if (clearingScope) return;
    setClearingScope(scope);
    try {
      await api.clearCache(scope);
      await loadCacheStats();
      toast(`${label}已清理`, "ok");
    } catch (e) {
      toast((e as Error).message || "清理失败", "info");
    } finally {
      setClearingScope(null);
    }
  };

  const handleExportBackup = async () => {
    const json = exportUserData();
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(json);
      toast("备份数据已复制到剪贴板", "ok");
    } catch {
      setExportJson(json);
      setExportOpen(true);
      toast("剪贴板不可用，请在弹窗中复制或下载备份", "info");
    }
  };

  const downloadBackupJson = (json: string) => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    const fileName = `guoplay-backup-${y}${m}${d}.json`;
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已导出 ${fileName}`, "ok");
  };

  const exportSourceProfile = async () => {
    setSourceBusy(true);
    try {
      const json = await api.sourceProfileExport();
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "source-profile.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast("数据源配置已导出，请私密保存", "ok");
    } catch (e) {
      toast((e as Error).message || "导出数据源配置失败", "info");
    } finally {
      setSourceBusy(false);
    }
  };

  const importSourceProfile = async () => {
    const normalized = sourceText.replace(/^\uFEFF/, "").trim();
    if (!normalized) {
      setSourceErr("请先选择或粘贴数据源配置");
      toast("请先选择或粘贴数据源配置", "info");
      return;
    }
    setSourceBusy(true);
    setSourceErr("");
    try {
      await importProfileAction(normalized);
      setSourceOpen(false);
      setSourceText("");
      setSourceFileName("");
      setSourceErr("");
      toast("数据源配置已导入", "ok");
    } catch (e) {
      const msg = (e as Error).message || "导入数据源配置失败";
      setSourceErr(msg);
      toast(msg, "info");
    } finally {
      setSourceBusy(false);
    }
  };

  const openPinEditModal = (space: SourceProfileSpace) => {
    setPinModalSpace(space);
    setCurrentPinInput("");
    setNewPinInput("");
    setConfirmPinInput("");
    setPinErr("");
  };

  const submitPinEdit = async () => {
    if (!pinModalSpace) return;
    if (pinModalSpace.pinSet && !currentPinInput) {
      setPinErr("请输入当前 PIN");
      return;
    }
    if (!/^[\x21-\x7e]{4,32}$/.test(newPinInput)) {
      setPinErr("PIN 需要为 4 到 32 位非空白字符");
      return;
    }
    if (newPinInput !== confirmPinInput) {
      setPinErr("两次输入的新 PIN 不一致");
      return;
    }
    setPinBusy(true);
    setPinErr("");
    try {
      await setSpacePin(pinModalSpace.id, newPinInput, pinModalSpace.pinSet ? currentPinInput : undefined);
      setPinModalSpace(null);
    } catch (e) {
      setPinErr((e as Error).message || "PIN 设置失败");
    } finally {
      setPinBusy(false);
    }
  };

  const checkUpdate = async () => {
    setChecking(true);
    try {
      const info = await api.checkUpdate();
      if (info.has_update) setUpdate(info);
      else toast(`已是最新版本 v${info.current}`, "ok");
    } catch (e) {
      toast((e as Error).message || "检查更新失败", "info");
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 apple-glass-chrome border-b border-line" style={{ paddingTop: "calc(var(--sat, 0px) + 8px)" }}>
        <div className="px-3 pb-3 max-w-[720px] mx-auto w-full">
          <button onClick={onBack} aria-label="返回" className="w-9 h-9 -ml-1 rounded-full flex items-center justify-center text-primary hover:bg-s3 pressable"><IBack size={20} /></button>
          <h1 className="px-2 mt-0.5 text-[28px] font-bold tracking-[-0.025em] text-on leading-tight">设置</h1>
          <div className="px-2 text-[11px] text-mut mt-0.5">外观与播放 · 空间 · 网络 · 数据 · 诊断</div>
        </div>
      </div>

      <div className="flex-1 scroll-y px-4 pt-2" style={{ paddingBottom: "calc(var(--sab, 0px) + 40px)" }}>
        <div className={wide ? "max-w-[720px] mx-auto" : "max-w-2xl mx-auto"}>
          {!sourceProfile?.configured && (
            <SettingsSection title="快速开始 · 导入数据源">
              <div className="flex items-center gap-3 px-3.5 py-3.5">
                <RowIcon tone="indigo"><ILink size={15} /></RowIcon>
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] text-on font-semibold">外部数据源配置</div>
                  <div className="text-[11px] text-mut mt-0.5">导入后将自动返回首页片库</div>
                </div>
                <button
                  type="button"
                  onClick={() => { setSourceText(""); setSourceFileName(""); setSourceErr(""); setSourceOpen(true); }}
                  className="px-3.5 h-8 rounded-full bg-primary text-on-primary text-[12px] font-semibold pressable shrink-0"
                >
                  导入配置
                </button>
              </div>
            </SettingsSection>
          )}
          <SettingsSection title="外观与播放">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <RowIcon tone="indigo">{theme === "light" ? <ISun size={15} /> : <IMoon size={15} />}</RowIcon>
              <div className="flex-1 min-w-0">
                <div className="text-[13px] text-on font-medium">外观模式</div>
                <div className="text-[11px] text-mut">中性石墨深色、极简浅色与纯黑外观</div>
              </div>
              <SegmentedControl
                className="w-[158px] shrink-0"
                ariaLabel="外观模式"
                value={theme}
                onChange={setTheme}
                options={[{ value: "dark", label: "深色" }, { value: "light", label: "浅色" }, { value: "amoled", label: "纯黑" }]}
              />
            </div>

            <div className="flex items-center gap-3 px-3.5 py-3">
              <RowIcon tone="pink"><IPlayF size={14} /></RowIcon>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on font-medium">自动连播下一集</div>
                <div className="text-[10.5px] text-mut mt-0.5">每集播完后自动切入下一集（当前默认倍速 {playbackRate}x）</div>
              </div>
              <Toggle on={autoNext} onChange={setAutoNext} label="自动连播下一集" />
            </div>

            <div className="flex items-center gap-3 px-3.5 py-3">
              <RowIcon tone="blue"><IVolMute size={15} /></RowIcon>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on font-medium">启动时静音</div>
                <div className="text-[10.5px] text-mut">默认开启，每次启动均静音；关闭后记住上次静音状态。下次启动生效。</div>
              </div>
              <Toggle on={muteOnStartup} onChange={setMuteOnStartup} label="启动时静音" />
            </div>

            {platform === "android" && (
              <div className="flex items-start gap-3 px-3.5 py-3">
                <RowIcon tone="amber"><IAmbient size={15} /></RowIcon>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[13px] font-medium text-on">夜间微光护眼调光</span>
                    <span className="text-[11px] font-semibold text-primary tabular-nums">
                      {screenDim === 0 ? "原生亮度" : `已压暗 ${Math.round(screenDim * 100)}%`}
                    </span>
                  </div>
                  <div className="text-[11px] text-mut mb-2 leading-relaxed">
                    在系统最低亮度基础上进一步叠加暗光遮罩，暗光环境下观影更柔和。
                  </div>
                  <input
                    type="range"
                    aria-label="夜间微光护眼调光"
                    min="0"
                    max="0.65"
                    step="0.05"
                    value={screenDim}
                    onChange={(e) => setScreenDim(parseFloat(e.target.value))}
                    className="w-full h-1.5 bg-s3 rounded-lg appearance-none cursor-pointer accent-primary"
                  />
                </div>
              </div>
            )}

            <div className="flex flex-col gap-2 px-3.5 py-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <RowIcon tone="purple"><IClock size={15} /></RowIcon>
                  <div>
                    <div className="text-[12.5px] text-on font-medium">睡眠定时关闭</div>
                    <div className="text-[10.5px] text-mut mt-0.5">
                      {sleepTimerMinutes === null
                        ? "未开启 · 适合睡前观看，时间到自动暂停播放并省电"
                        : sleepTimerMinutes === -1
                          ? "已开启：当前集数播放完毕后自动暂停"
                          : `已开启：将在约 ${Math.max(1, Math.ceil(((sleepTimerDeadline || 0) - Date.now()) / 60000))} 分钟后暂停`}
                    </div>
                  </div>
                </div>
                {sleepTimerMinutes !== null && (
                  <button
                    type="button"
                    onClick={() => { setSleepTimer(null); toast("已取消睡眠定时", "ok"); }}
                    className="px-2.5 py-1 rounded-full text-danger text-[11px] font-semibold pressable shrink-0"
                    style={{ background: "rgba(251, 113, 133, 0.18)" }}
                  >
                    取消定时
                  </button>
                )}
              </div>
              <div className="grid grid-cols-6 gap-1.5 mt-1">
                {[
                  { label: "关闭", val: null },
                  { label: "15分", val: 15 },
                  { label: "30分", val: 30 },
                  { label: "45分", val: 45 },
                  { label: "60分", val: 60 },
                  { label: "本集完", val: -1 },
                ].map((item) => {
                  const active = sleepTimerMinutes === item.val;
                  return (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => {
                        setSleepTimer(item.val);
                        toast(item.val ? `已设置睡眠定时：${item.label}` : "已关闭睡眠定时", "ok");
                      }}
                      className={`py-1.5 rounded-lg text-[11px] font-semibold transition-all pressable ${
                        active ? "bg-primary text-on-primary shadow-xs" : "bg-s2 border border-line text-mut hover:text-on"
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </SettingsSection>

          <SettingsSection title="本地数据">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <RowIcon tone="amber"><IStarF size={14} /></RowIcon>
              <div className="flex-1">
                <div className="text-[13px] text-on font-medium">追剧收藏</div>
                <div className="text-[11px] text-mut tabular-nums">{favs.length} 部收藏 · {history.length} 条观看记录</div>
              </div>
            </div>
            <div className="flex items-center gap-3 px-3.5 py-3">
              <RowIcon tone="blue"><IDownload size={15} /></RowIcon>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on font-medium">数据备份与迁移</div>
                <div className="text-[10.5px] text-mut mt-0.5">导出收藏、进度与跳过规则为 JSON 离线备份，支持文件导入恢复</div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => { void handleExportBackup(); }}
                  className="px-2.5 py-1 rounded-lg bg-s2 border border-line hover:bg-s3 text-primary text-[11px] font-semibold pressable"
                >
                  导出备份
                </button>
                <button
                  type="button"
                  onClick={() => { setImportText(""); setImportFileName(""); setImportOpen(true); }}
                  className="px-2.5 py-1 rounded-lg bg-s2 border border-line hover:bg-s3 text-on text-[11px] font-semibold pressable"
                >
                  导入恢复
                </button>
              </div>
            </div>
            <button onClick={() => setClearOpen(true)} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable">
              <RowIcon tone="teal"><IBroom size={15} /></RowIcon>
              <div className="flex-1">
                <div className="text-[12.5px] text-on font-medium">清理缓存</div>
                <div className="text-[10.5px] text-mut">查看封面 / 视频流 / 日志占用并分级清理</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
          </SettingsSection>

          <SettingsSection title="空间与隐私" footer="切换空间会清空播放信息、内容缓存与媒体缓存。收藏、观看进度、跳过规则和搜索记录不会跨空间显示。">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <RowIcon tone="purple"><ILockF size={15} /></RowIcon>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on font-medium">{activeSpace?.name || "默认片库"}</div>
                <div className="text-[10.5px] text-mut mt-0.5 truncate">
                  {sourceProfile?.configured
                    ? `${activeSpace?.providerType === "standard-content" ? "标准内容服务" : "多线路容灾"} · ${activeSpace?.uiMode === "feed" ? "沉浸刷剧" : "影院大厅"} · ${activeSpace?.theme === "amoled" ? "纯黑主题" : activeSpace?.theme === "light" ? "浅色主题" : "深色主题"}`
                    : "尚未导入数据源"}
                </div>
              </div>
              <span className="px-2 py-1 rounded-full bg-s2 border border-line text-[10px] font-semibold text-primary">当前空间</span>
            </div>
            {sourceProfile?.spaces.map((space) => {
              const active = space.id === activeSpaceId;
              return (
                <div key={space.id} className="flex items-center">
                  <button
                    type="button"
                    disabled={!sourceProfile.configured}
                    onClick={() => {
                      if (active) {
                        toast("当前已在该空间", "info");
                        return;
                      }
                      setSpaceModal({ id: space.id, intent: space.locked && !space.pinSet ? "setpin" : "switch" });
                    }}
                    className="flex-1 min-w-0 flex items-center gap-3 px-3.5 py-3 text-left pressable hover:bg-s2 disabled:opacity-50"
                  >
                    <span className="w-7 h-7 rounded-[7px] bg-s2 border border-line flex items-center justify-center text-mut shrink-0">
                      {space.locked ? <ILockF size={13} /> : <IGrid size={13} />}
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="block text-[12.5px] font-semibold text-on truncate">{space.name}</span>
                      <span className="block text-[10.5px] text-mut mt-0.5 truncate">
                        {space.providerType === "standard-content" ? "标准内容服务" : "多线路容灾"}
                        {space.baseUrl ? ` · ${hostOf(space.baseUrl)}` : space.lineCount > 0 ? ` · ${space.lineCount} 条线路` : ""}
                        {" · "}
                        {space.locked ? space.pinSet ? "已设置 PIN" : "待设置 PIN" : "无密码锁"}
                      </span>
                    </span>
                    {active ? <ICheck size={16} className="text-primary shrink-0" /> : (
                      <span className="text-[10.5px] font-semibold text-primary shrink-0">
                        {space.locked && !space.pinSet ? "设置 PIN" : space.locked ? "解锁切换" : "切换"}
                      </span>
                    )}
                  </button>
                  {sourceProfile.configured && space.locked && space.pinSet && (
                    <button
                      type="button"
                      onClick={() => openPinEditModal(space)}
                      className="mr-3 px-2.5 py-1 rounded-lg bg-s2 border border-line hover:bg-s3 text-[10.5px] font-semibold text-on shrink-0 pressable"
                    >
                      修改 PIN
                    </button>
                  )}
                </div>
              );
            })}
            {!sourceProfile?.spaces.length && (
              <div className="px-3.5 py-3 text-[11px] text-mut">导入数据源配置后，可在这里管理默认空间与隐私空间。</div>
            )}
          </SettingsSection>

          {sourceProfile?.configured && (
            <SettingsSection title="数据源" footer="配置仅保存在本机应用数据目录，不会写入公开仓库；导出文件可能包含站点地址或凭据，请勿分享。">
              <div className="flex items-center gap-3 px-3.5 py-3">
                <RowIcon tone="indigo"><ILink size={15} /></RowIcon>
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] text-on font-medium">外部数据源配置</div>
                  <div className="text-[10.5px] text-mut mt-0.5 truncate">
                    {`${sourceProfile.spaces.length} 个空间 · ${activeSpace?.providerType === "standard-content" ? "标准内容服务" : "多线路容灾"}${activeSpace?.baseUrl ? ` · ${hostOf(activeSpace.baseUrl)}` : activeSpace?.lineCount ? ` · ${activeSpace.lineCount} 条线路` : ""}`}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={sourceBusy}
                    onClick={() => { void exportSourceProfile(); }}
                    className="px-2.5 py-1 rounded-lg bg-s2 border border-line hover:bg-s3 text-primary text-[11px] font-semibold pressable disabled:opacity-50"
                  >
                    导出配置
                  </button>
                  <button
                    type="button"
                    onClick={() => { setSourceText(""); setSourceFileName(""); setSourceErr(""); setSourceOpen(true); }}
                    className="px-2.5 py-1 rounded-lg bg-s2 border border-line hover:bg-s3 text-on text-[11px] font-semibold pressable"
                  >
                    导入配置
                  </button>
                </div>
              </div>
            </SettingsSection>
          )}

          <SettingsSection title="网络与安全">
            {restPoolAvailable && (
              <button onClick={() => setLineOpen(true)} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable">
                <RowIcon tone="green"><IBoltF size={15} /></RowIcon>
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] text-on font-medium">线路</div>
                  <div className="text-[10.5px] text-mut truncate">{lineBase ? hostOf(lineBase) : "尚未设置线路"}</div>
                </div>
                <IChevR size={15} className="text-mut" />
              </button>
            )}
            <div className="flex items-center gap-3 px-3.5 py-3">
              <RowIcon tone="blue"><ILockF size={14} /></RowIcon>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on font-medium">严格安全模式</div>
                <div className="text-[10.5px] text-mut">
                  {cliRelaxed
                    ? "已由启动参数 --no-strict 切换为兼容模式；可手动重新开启"
                    : "默认开启，防上游投毒与内网探测；若导致正文或特殊代理异常可关闭（或用 --no-strict 启动）"}
                </div>
              </div>
              <Toggle
                on={strictSecurity}
                disabled={!strictSecurityReady || securityPending}
                onChange={(on) => {
                  void setStrictSecurity(on).then(() => {
                    toast(on ? "已开启严格安全模式" : "已切换为兼容模式（关闭激进清洗与守卫）", "info");
                  }).catch(() => toast("安全设置保存失败，已保持原模式", "info"));
                }}
                label="严格安全模式"
              />
            </div>
            <button disabled={diagBusy} onClick={async () => {
              if (diagBusy) return;
              setDiagBusy(true);
              try {
                const text = JSON.stringify(await api.netDiag(), null, 2);
                logLine(`[net_diag] ${text}`);
                setDiagText(text);
              } catch (e) {
                toast((e as Error).message || "诊断失败", "info");
              } finally {
                setDiagBusy(false);
              }
            }} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable disabled:opacity-60">
              <RowIcon tone="teal"><ICpu size={15} /></RowIcon>
              <div className="flex-1">
                <div className="text-[13px] text-on font-medium">网络诊断</div>
                <div className="text-[10.5px] text-mut">{diagBusy ? "正在检测 DNS / 系统代理 / 官网连通性…" : "检测 DNS / 系统代理 / 官网连通性"}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
          </SettingsSection>

          <SettingsSection title="诊断与关于">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <RowIcon tone="gray"><IFileText size={15} /></RowIcon>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on font-medium">播放诊断日志</div>
                <div className="text-[10.5px] text-mut">记录点击、拖动、切页和缓冲过程；复现问题后可关闭并复制日志</div>
                {playbackLog.error && <div role="alert" className="text-[10.5px] text-danger">{playbackLog.error}</div>}
              </div>
              <Toggle label="播放诊断日志" on={playbackLog.enabled} disabled={!playbackLog.ready || playbackLog.pending}
                onChange={(on) => { void setPlaybackLog(on).then(() => toast(on ? "已开启播放诊断，请复现问题" : "已关闭播放诊断，已有日志保留", "ok")).catch(() => toast("日志设置保存失败，请重试", "info")); }} />
            </div>
            <button disabled={!playbackLog.ready || playbackLog.pending || copyingLog} onClick={async () => {
              setCopyingLog(true);
              try { await copyPlaybackLog(); toast("播放诊断日志已复制", "ok"); }
              catch (e) { toast((e as Error).message || "复制日志失败", "info"); }
              finally { setCopyingLog(false); }
            }} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable disabled:opacity-60">
              <RowIcon tone="gray"><IFileText size={15} /></RowIcon>
              <div className="flex-1 min-w-0">
                <div className="text-[13px] text-on font-medium">{copyingLog ? "正在复制…" : "复制播放诊断日志"}</div>
                <div className="text-[10.5px] text-mut break-all">{playbackLog.path || "日志仅保存在本机"}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>

            <button onClick={checkUpdate} disabled={checking} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable disabled:opacity-60">
              <RowIcon tone="blue"><IRefresh size={15} /></RowIcon>
              <div className="flex-1">
                <div className="text-[12.5px] text-on font-medium">检查更新</div>
                <div className="text-[10.5px] text-mut">{checking ? "检查中…" : `当前 v${APP_VERSION} · 对比 GitHub Release`}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
            <button onClick={() => setAbout(true)} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable">
              <RowIcon tone="gray"><IInfo size={15} /></RowIcon>
              <div className="flex-1">
                <div className="text-[13px] font-medium text-on">关于 GuoPlay</div>
                <div className="text-[10.5px] text-mut">版本 {APP_VERSION} · 仅限非商业使用</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
          </SettingsSection>

          <div className="text-center text-[10px] text-dim mt-5">GuoPlay {APP_VERSION} · {platform === "android" ? "Android" : platform === "ios" ? "iOS" : platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} 客户端</div>
        </div>
      </div>

      <LinePicker open={lineOpen} onClose={() => { setLineOpen(false); readLine(); }} />
      <SpaceSwitchModal
        open={!!spaceModal}
        onClose={() => setSpaceModal(null)}
        targetId={spaceModal?.id}
        intent={spaceModal?.intent}
      />

      {/* 修改/设置空间 PIN Modal */}
      <Modal open={!!pinModalSpace} onClose={() => { if (!pinBusy) setPinModalSpace(null); }} width={360}>
        {pinModalSpace && (
          <div className="p-5">
            <div className="text-[15px] font-bold text-on">
              {pinModalSpace.pinSet ? `修改「${pinModalSpace.name}」PIN` : `设置「${pinModalSpace.name}」PIN`}
            </div>
            <p className="text-[11.5px] text-mut mt-1 leading-relaxed">
              {pinModalSpace.pinSet
                ? "修改已设定的空间密码时，请先输入当前 PIN 以完成验证。"
                : "为启用了密码锁的空间设置 4 到 32 位非空白字符 PIN。"}
            </p>
            {pinModalSpace.pinSet && (
              <input
                type="password"
                value={currentPinInput}
                onChange={(e) => setCurrentPinInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void submitPinEdit(); }}
                placeholder="当前 PIN"
                autoComplete="off"
                className="w-full mt-3 h-10 px-3 rounded-(--r-ctl) bg-s1 border border-line text-[13px] text-on outline-none focus:border-primary"
              />
            )}
            <input
              type="password"
              value={newPinInput}
              onChange={(e) => setNewPinInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void submitPinEdit(); }}
              placeholder={pinModalSpace.pinSet ? "新 PIN（4-32 位非空白字符）" : "设置 PIN（4-32 位非空白字符）"}
              autoComplete="off"
              className={`w-full ${pinModalSpace.pinSet ? "mt-2" : "mt-3"} h-10 px-3 rounded-(--r-ctl) bg-s1 border border-line text-[13px] text-on outline-none focus:border-primary`}
            />
            <input
              type="password"
              value={confirmPinInput}
              onChange={(e) => setConfirmPinInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void submitPinEdit(); }}
              placeholder="再次输入新 PIN"
              autoComplete="off"
              className="w-full mt-2 h-10 px-3 rounded-(--r-ctl) bg-s1 border border-line text-[13px] text-on outline-none focus:border-primary"
            />
            {pinErr && <div role="alert" className="text-[11.5px] text-danger mt-2">{pinErr}</div>}
            <div className="flex gap-2 mt-4">
              <button
                type="button"
                disabled={pinBusy}
                onClick={() => setPinModalSpace(null)}
                className="flex-1 h-9 rounded-(--r-ctl) bg-s3 border border-line text-[12px] text-on pressable disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={pinBusy}
                onClick={() => { void submitPinEdit(); }}
                className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12px] font-bold text-on-primary pressable disabled:opacity-60"
              >
                {pinBusy ? "保存中…" : pinModalSpace.pinSet ? "确认修改" : "确认设置"}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* 网络诊断可视化弹窗 */}
      <Modal open={diagText !== null} onClose={() => setDiagText(null)} width={440}>
        <div className="p-5">
          <div className="text-[15.5px] font-semibold text-on">网络诊断结果</div>
          <div className="text-[11px] text-mut mt-1">已同步写入本地运行日志，可一键复制给排查工具或开发者。</div>
          <pre className="mt-3 max-h-[280px] overflow-auto rounded-xl bg-s2 border border-line p-3 text-[11px] leading-relaxed text-on-85 font-mono select-text whitespace-pre-wrap break-all">
            {diagText}
          </pre>
          <div className="flex gap-2.5 mt-4">
            <button type="button" onClick={() => setDiagText(null)}
              className="flex-1 h-9 rounded-(--r-ctl) bg-s2 border border-line text-[12px] font-medium text-on hover:bg-s3 pressable">
              关闭
            </button>
            <button type="button" onClick={async () => {
              if (!diagText) return;
              try {
                if (!navigator.clipboard?.writeText) throw new Error("当前环境剪贴板不可用");
                await navigator.clipboard.writeText(diagText);
                toast("诊断结果已复制", "ok");
              } catch (e) {
                toast((e as Error).message || "复制失败", "info");
              }
            }} className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12px] font-semibold text-on-primary pressable">
              复制 JSON
            </button>
          </div>
        </div>
      </Modal>

      {/* 关于弹窗 */}
      <Modal open={about} onClose={() => setAbout(false)} width={392}>
        <div className="p-5">
          <div className="flex items-center gap-3">
            <span className="w-11 h-11 rounded-(--r-sm) brand-grad flex items-center justify-center text-on-primary text-[17px] font-black">G</span>
            <div>
              <div className="text-[16px] font-bold text-on leading-tight">GuoPlay</div>
              <div className="text-[11px] text-mut mt-0.5">果果播放器 · 第三方客户端 v{APP_VERSION}</div>
            </div>
          </div>

          <p className="text-[12px] text-mut leading-relaxed mt-4">
            基于 Rust + Tauri 2 构建的跨平台客户端，支持 Windows、macOS、Android 与 Linux。
            采用暗夜影院设计系统，播放器融合极简竖屏信息流与多线路阶梯熔断守护。
          </p>

          <div className="mt-4 rounded-(--r-sm) bg-s2 border border-line p-3 text-[11px] text-mut leading-relaxed">
            本项目仅供学习与交流，所有内容均来自上游站点，客户端不存储、不分发任何视频内容。
            请于 24 小时内删除相关资源，并支持正版。
          </div>

          <div className="mt-4 divide-y divide-line">
            <button onClick={() => {
              if (!navigator.clipboard?.writeText) {
                toast("剪贴板不可用，请手动复制仓库地址", "info");
                return;
              }
              navigator.clipboard.writeText("https://github.com/Gingtin/GuoPlay")
                .then(() => toast("仓库地址已复制", "ok"))
                .catch(() => toast("复制失败，请手动复制仓库地址", "info"));
            }}
              className="w-full flex items-center gap-2 py-2.5 text-left pressable">
              <ILink size={15} className="text-mut" />
              <span className="text-[12px] text-on">github.com/Gingtin/GuoPlay</span>
              <span className="ml-auto text-[10.5px] text-primary">复制</span>
            </button>
            <div className="flex items-center gap-2 py-2.5">
              <IInfo size={15} className="text-mut" />
              <span className="text-[12px] text-on">PolyForm Noncommercial 1.0.0</span>
              <span className="ml-auto text-[10.5px] text-mut">仅限非商业</span>
            </div>
          </div>

          <button onClick={() => setAbout(false)} className="mt-4 w-full h-9 rounded-(--r-ctl) bg-s3 border border-line text-[12.5px] text-on pressable">知道了</button>
        </div>
      </Modal>

      {/* 外部数据源配置导入 */}
      <Modal open={sourceOpen} onClose={() => { if (!sourceBusy && !sourceReading) setSourceOpen(false); }} width={392}>
        <div className="p-5">
          <div className="text-[14.5px] font-bold text-on">导入数据源配置</div>
          <p className="text-[11.5px] text-mut mt-1 leading-relaxed">
            选择本地 source-profile.json 或粘贴配置内容。导入后会替换当前数据源配置，并清理媒体缓存。
          </p>
          <label className="mt-3 flex items-center justify-between px-3 py-2 rounded-xl bg-s1 border border-line cursor-pointer hover:bg-s3 transition-colors">
            <span className="text-[11.5px] text-on truncate">
              {sourceReading ? "正在读取文件…" : sourceFileName ? `已选文件：${sourceFileName}` : "选择本地配置文件 (.json)"}
            </span>
            <span className="text-[11px] font-semibold text-primary shrink-0 ml-2">浏览文件</span>
            <input
              type="file"
              accept={platform === "android" ? undefined : "application/json,.json"}
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (!file) return;
                if (file.size > 1_000_000) {
                  setSourceFileName("");
                  setSourceErr("配置文件超过 1 MB 上限，请检查是否选错文件");
                  toast("配置文件过大", "info");
                  return;
                }
                setSourceReading(true);
                setSourceErr("");
                void file.text()
                  .then((txt) => {
                    if (!mountedRef.current) return;
                    setSourceFileName(file.name);
                    setSourceText(txt.replace(/^\uFEFF/, ""));
                  })
                  .catch(() => {
                    if (!mountedRef.current) return;
                    setSourceFileName("");
                    setSourceErr("读取配置文件失败，请尝试复制 JSON 文本直接粘贴");
                    toast("读取配置文件失败", "info");
                  })
                  .finally(() => { if (mountedRef.current) setSourceReading(false); });
              }}
            />
          </label>
          <textarea
            value={sourceText}
            onChange={(e) => { setSourceText(e.target.value); if (sourceErr) setSourceErr(""); }}
            placeholder='{"schemaVersion":1,"spaces":[...]}'
            rows={7}
            className="w-full mt-2.5 p-2.5 rounded-xl bg-s1 border border-line text-[11px] text-on placeholder-dim outline-none font-mono"
          />
          {sourceErr && (
            <div role="alert" className="mt-2 rounded-lg bg-s2 border border-line px-2.5 py-2 text-[11.5px] text-danger leading-relaxed break-words">
              {sourceErr}
            </div>
          )}
          <div className="flex gap-2 mt-4">
            <button type="button" disabled={sourceBusy || sourceReading} onClick={() => setSourceOpen(false)} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 border border-line text-[12px] text-on pressable disabled:opacity-50">取消</button>
            <button
              type="button"
              disabled={sourceBusy || sourceReading}
              onClick={() => { void importSourceProfile(); }}
              className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12px] font-bold text-on-primary pressable disabled:opacity-60"
            >
              {sourceBusy ? "处理中…" : sourceReading ? "读取中…" : "确定导入"}
            </button>
          </div>
        </div>
      </Modal>

      {/* 缓存统计与分级清理 Modal */}
      <Modal open={clearOpen} onClose={() => setClearOpen(false)} width={360}>
        <div className="p-5">
          <div className="flex items-center justify-between">
            <div className="text-[15px] font-bold text-on">缓存占用与清理</div>
            <span className="text-[11px] font-semibold text-primary tabular-nums">
              {statsLoading ? "统计中…" : cacheStats ? `总计 ${fmtBytes(cacheStats.total_bytes)}` : statsErr ? "获取失败" : ""}
            </span>
          </div>
          <p className="text-[11.5px] text-mut leading-relaxed mt-1.5">
            收藏、观看历史、搜索记录与登录状态不会受影响，可按需分项清理。
          </p>

          {statsErr && <div className="mt-2 text-[11px] text-danger">{statsErr}</div>}

          <div className="mt-3 rounded-xl bg-s1 border border-line divide-y divide-line">
            <div className="flex items-center justify-between px-3 py-2.5 gap-2">
              <div>
                <div className="text-[12px] font-medium text-on">封面图片缓存</div>
                <div className="text-[10.5px] text-mut tabular-nums">
                  {cacheStats ? `${cacheStats.images.count} 张 · ${fmtBytes(cacheStats.images.bytes)}` : statsErr && !statsLoading ? "获取失败" : "读取中…"}
                </div>
              </div>
              <button
                type="button"
                disabled={!!clearingScope}
                onClick={() => { void runClearScope("images", "封面缓存"); }}
                className="px-2.5 py-1 rounded-lg bg-s3 border border-line text-[11px] font-semibold text-on pressable disabled:opacity-50"
              >
                {clearingScope === "images" ? "清理中…" : "清理"}
              </button>
            </div>

            <div className="flex items-center justify-between px-3 py-2.5 gap-2">
              <div>
                <div className="text-[12px] font-medium text-on">视频流与分片缓存</div>
                <div className="text-[10.5px] text-mut tabular-nums">
                  {cacheStats ? `${cacheStats.media.count} 项 · ${fmtBytes(cacheStats.media.bytes)}` : statsErr && !statsLoading ? "获取失败" : "读取中…"}
                </div>
              </div>
              <button
                type="button"
                disabled={!!clearingScope}
                onClick={() => { void runClearScope("media", "视频流缓存"); }}
                className="px-2.5 py-1 rounded-lg bg-s3 border border-line text-[11px] font-semibold text-on pressable disabled:opacity-50"
              >
                {clearingScope === "media" ? "清理中…" : "清理"}
              </button>
            </div>

            <div className="flex items-center justify-between px-3 py-2.5 gap-2">
              <div>
                <div className="text-[12px] font-medium text-on">本地诊断日志</div>
                <div className="text-[10.5px] text-mut tabular-nums">
                  {cacheStats ? fmtBytes(cacheStats.logs.bytes) : statsErr && !statsLoading ? "获取失败" : "读取中…"}
                </div>
              </div>
              <button
                type="button"
                disabled={!!clearingScope}
                onClick={() => { void runClearScope("logs", "本地日志"); }}
                className="px-2.5 py-1 rounded-lg bg-s3 border border-line text-[11px] font-semibold text-on pressable disabled:opacity-50"
              >
                {clearingScope === "logs" ? "清理中…" : "清理"}
              </button>
            </div>
          </div>

          <div className="flex gap-2 mt-4">
            <button onClick={() => setClearOpen(false)} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 border border-line text-[12.5px] text-on pressable">关闭</button>
            <button
              disabled={!!clearingScope}
              onClick={() => { void runClearScope("all", "全部缓存"); }}
              className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12.5px] font-bold text-on-primary pressable disabled:opacity-60"
            >
              {clearingScope === "all" ? "清理中…" : "全部清理"}
            </button>
          </div>
        </div>
      </Modal>

      {/* 导出备份降级弹窗 */}
      <Modal open={exportOpen} onClose={() => setExportOpen(false)} width={360}>
        <div className="p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[14.5px] font-bold text-on">离线备份数据</div>
            <button
              type="button"
              aria-label="关闭导出弹窗"
              onClick={() => setExportOpen(false)}
              className="w-7 h-7 rounded-full bg-s3 border border-line text-mut hover:text-on flex items-center justify-center pressable"
            >
              ×
            </button>
          </div>
          <p className="text-[11.5px] text-mut mt-1 leading-relaxed">
            可全选下方 JSON 文本复制保存，或直接下载为本地备份文件。
          </p>
          <textarea
            readOnly
            value={exportJson}
            rows={6}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full mt-3 p-2.5 rounded-xl bg-s1 border border-line text-[11px] text-on outline-none font-mono"
          />
          <div className="flex gap-2 mt-4">
            <button
              type="button"
              onClick={async () => {
                try {
                  if (!navigator.clipboard?.writeText) throw new Error("unavailable");
                  await navigator.clipboard.writeText(exportJson);
                  toast("备份数据已复制到剪贴板", "ok");
                } catch {
                  toast("请长按文本框全选复制，或点击下载文件", "info");
                }
              }}
              className="flex-1 h-9 rounded-(--r-ctl) bg-s3 border border-line text-[12px] text-on pressable"
            >
              重试复制
            </button>
            <button
              type="button"
              onClick={() => downloadBackupJson(exportJson)}
              className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12px] font-bold text-on-primary flex items-center justify-center gap-1.5 pressable"
            >
              <IDownload size={13} />
              <span>下载文件</span>
            </button>
          </div>
        </div>
      </Modal>

      {/* 导入恢复 Modal（支持粘贴 JSON 与选择 .json 文件） */}
      <Modal open={importOpen} onClose={() => { if (!importReading) setImportOpen(false); }} width={360}>
        <div className="p-5">
          <div className="text-[14.5px] font-bold text-on">导入数据恢复</div>
          <p className="text-[11.5px] text-mut mt-1 leading-relaxed">
            粘贴备份 JSON 内容或选择本地 JSON 备份文件，导入时将自动合并去重。
          </p>
          <label className="mt-3 flex items-center justify-between px-3 py-2 rounded-xl bg-s1 border border-line cursor-pointer hover:bg-s3 transition-colors">
            <span className="text-[11.5px] text-on truncate">
              {importReading ? "正在读取文件…" : importFileName ? `已选文件：${importFileName}` : "选择本地备份文件 (.json)"}
            </span>
            <span className="text-[11px] font-semibold text-primary shrink-0 ml-2">浏览文件</span>
            <input
              type="file"
              accept={platform === "android" ? undefined : "application/json,.json"}
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (!file) return;
                if (file.size > 2_000_000) {
                  setImportFileName("");
                  setImportErr("备份文件超过 2 MB 上限，请检查是否选错文件");
                  toast("备份文件过大", "info");
                  return;
                }
                setImportReading(true);
                setImportErr("");
                void file.text().then((txt) => {
                  if (!mountedRef.current) return;
                  setImportFileName(file.name);
                  setImportText(txt.replace(/^\uFEFF/, ""));
                }).catch(() => {
                  if (!mountedRef.current) return;
                  setImportFileName("");
                  setImportErr("读取备份文件失败，请尝试复制 JSON 文本直接粘贴");
                  toast("读取备份文件失败", "info");
                }).finally(() => { if (mountedRef.current) setImportReading(false); });
              }}
            />
          </label>
          <textarea
            value={importText}
            onChange={(e) => { setImportText(e.target.value); if (importErr) setImportErr(""); }}
            placeholder='粘贴导出的备份内容 {"version":1, "favs":[...], ...}'
            rows={5}
            className="w-full mt-2.5 p-2.5 rounded-xl bg-s1 border border-line text-[11px] text-on placeholder-dim outline-none font-mono"
          />
          {importErr && (
            <div role="alert" className="mt-2 rounded-lg bg-s2 border border-line px-2.5 py-2 text-[11.5px] text-danger leading-relaxed break-words">
              {importErr}
            </div>
          )}
          <div className="flex gap-2 mt-4">
            <button type="button" disabled={importReading} onClick={() => setImportOpen(false)} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 border border-line text-[12px] text-on pressable disabled:opacity-50">取消</button>
            <button
              type="button"
              disabled={importReading}
              onClick={() => {
                if (!importText.trim()) { setImportErr("请先选择或粘贴备份内容"); toast("请先选择或粘贴备份内容", "info"); return; }
                const res = importUserData(importText);
                if (res.ok) {
                  setImportErr("");
                  setImportOpen(false);
                  toast(res.count > 0 ? `成功恢复并合并 ${res.count} 条记录` : "备份中无可新增或更新的记录", res.count > 0 ? "ok" : "info");
                } else {
                  const msg = res.error || "备份数据解析失败，请检查格式";
                  setImportErr(msg);
                  toast(msg, "info");
                }
              }}
              className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12px] font-bold text-on-primary pressable disabled:opacity-60"
            >
              {importReading ? "读取中…" : "确定导入"}
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={!!update?.has_update} onClose={() => setUpdate(null)} width={392}>
        <div className="p-5">
          <div className="text-[15px] font-bold text-on">发现新版本</div>
          <p className="text-[11.5px] text-mut mt-1.5">
            v{update?.current} → <b className="text-on">v{update?.latest}</b>
            {update?.published_at ? ` · ${update.published_at.slice(0, 10)}` : ""}
          </p>
          {!!update?.notes && (
            <div className="mt-3 max-h-[180px] scroll-y rounded-(--r-sm) bg-s1 border border-line p-3 text-[11px] text-mut whitespace-pre-wrap leading-relaxed">{update.notes}</div>
          )}
          <div className="flex gap-2 mt-4">
            <button onClick={() => setUpdate(null)} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 border border-line text-[12.5px] text-on pressable">稍后</button>
            <button onClick={() => {
              if (!update) return;
              api.openUrl(update.url).catch(() => {
                if (!navigator.clipboard?.writeText) {
                  toast("复制失败，请手动复制下方下载地址", "info");
                  return;
                }
                navigator.clipboard.writeText(update.url)
                  .then(() => toast("下载地址已复制", "ok"))
                  .catch(() => toast("复制失败，请手动复制下方下载地址", "info"));
              });
            }} className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12.5px] font-semibold text-on-primary pressable">前往下载</button>
          </div>
          <div className="text-[10px] text-dim mt-2.5 break-all">{update?.url}</div>
        </div>
      </Modal>
    </div>
  );
}
