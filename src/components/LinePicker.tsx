import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  hostOf,
  isMobile,
  type LineHealth,
  type LineItem,
  type LineProbe,
  type LineState,
} from "../api";
import { useStoreFields } from "../store";
import { Modal, Sheet } from "./ui";
import { ICheck, IClose, IRefresh } from "../icons";

type ProbeMap = Record<string, LineProbe>;

/** 格式化剩余冷却倒计时（秒 → 如 `23h 40m` / `28m 15s` / `45s`） */
export function formatCooldown(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  if (s >= 60) {
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m ${String(rem).padStart(2, "0")}s`;
  }
  return `${s}s`;
}

/** 计算给定时刻下的实时冷却剩余秒数 */
export function liveCooldownSec(health: LineHealth | null | undefined, nowMs: number, fetchedAtMs: number): number {
  if (!health || health.status !== "cooling") return 0;
  if (typeof health.cooldown_until_ms === "number") {
    return Math.max(0, Math.ceil((health.cooldown_until_ms - nowMs) / 1000));
  }
  const elapsedSec = Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
  return Math.max(0, health.cooldown_remaining_sec - elapsedSec);
}

function tierOf(health: LineHealth | null | undefined, nowMs: number, fetchedAtMs: number): number {
  if (!health) return 0;
  if (health.status === "disabled") return 3;
  if (health.status === "cooling") {
    return liveCooldownSec(health, nowMs, fetchedAtMs) > 0 ? 2 : 1;
  }
  if (health.status === "half_open") return 1;
  return 0;
}

/** 前端分组内按健康分层 + 惩罚等级 + EWMA 延迟排序 */
export function sortItemsByHealth(items: LineItem[], nowMs: number, fetchedAtMs: number): LineItem[] {
  return [...items].sort((a, b) => {
    const ta = tierOf(a.health, nowMs, fetchedAtMs);
    const tb = tierOf(b.health, nowMs, fetchedAtMs);
    if (ta !== tb) return ta - tb;
    const pa = a.health?.penalty_level ?? 0;
    const pb = b.health?.penalty_level ?? 0;
    if (pa !== pb) return pa - pb;
    if (ta === 2) {
      const ca = liveCooldownSec(a.health, nowMs, fetchedAtMs);
      const cb = liveCooldownSec(b.health, nowMs, fetchedAtMs);
      if (ca !== cb) return ca - cb;
    }
    const ea = a.health?.ewma_latency_ms ?? 800;
    const eb = b.health?.ewma_latency_ms ?? 800;
    if (ea !== eb) return ea - eb;
    return a.url.localeCompare(b.url);
  });
}

function HealthBadge({
  health,
  probe,
  busy,
  nowMs,
  fetchedAtMs,
}: {
  health?: LineHealth | null;
  probe?: LineProbe;
  busy: boolean;
  nowMs: number;
  fetchedAtMs: number;
}) {
  if (busy) {
    return (
      <span className="inline-flex items-center gap-1 text-[10.5px] tabular-nums shrink-0 text-dim">
        <span className="w-3 h-3 spinner" />
        <span>测速中</span>
      </span>
    );
  }
  const effectiveHealth = probe?.health ?? health;
  const remainSec = liveCooldownSec(effectiveHealth, nowMs, fetchedAtMs);

  if (effectiveHealth?.status === "disabled") {
    return (
      <span
        data-line-status="disabled"
        title={effectiveHealth.last_error_kind ? `最近错误：${effectiveHealth.last_error_kind}` : "连续失败已触发永久熔断"}
        className="shrink-0 px-1.5 py-0.5 rounded text-danger text-[10px] font-semibold"
        style={{ background: "var(--p-danger-20)" }}>
        已熔断
      </span>
    );
  }
  if (effectiveHealth?.status === "cooling" && remainSec > 0) {
    return (
      <span
        data-line-status="cooling"
        title={effectiveHealth.last_error_kind ? `L${effectiveHealth.penalty_level} · ${effectiveHealth.last_error_kind}` : `L${effectiveHealth.penalty_level} 冷却中`}
        className="shrink-0 px-1.5 py-0.5 rounded text-amber text-[10px] font-semibold tabular-nums"
        style={{ background: "var(--p-amber-20)" }}>
        冷却 {formatCooldown(remainSec)}
      </span>
    );
  }
  if (effectiveHealth?.status === "half_open" || (effectiveHealth?.status === "cooling" && remainSec === 0)) {
    return (
      <span
        data-line-status="half_open"
        title={`L${effectiveHealth?.penalty_level ?? 1} 冷却期满，下次请求将单飞试探`}
        className="shrink-0 px-1.5 py-0.5 rounded text-primary text-[10px] font-semibold"
        style={{ background: "var(--p-primary-20)" }}>
        待试探
      </span>
    );
  }
  if (effectiveHealth?.status === "recovering") {
    const ms = probe?.ok ? probe.ms : effectiveHealth.ewma_latency_ms;
    return (
      <span
        data-line-status="recovering"
        title={`已降级至 L${effectiveHealth.penalty_level}，继续成功将完全恢复`}
        className="shrink-0 px-1.5 py-0.5 rounded text-amber text-[10px] font-semibold tabular-nums"
        style={{ background: "var(--p-amber-15)" }}>
        恢复中 L{effectiveHealth.penalty_level}{ms != null ? ` · ${ms}ms` : ""}
      </span>
    );
  }
  if (probe) {
    return (
      <span
        data-line-status={probe.ok ? "healthy" : "error"}
        title={probe.error || (probe.status ? `HTTP ${probe.status}` : "")}
        className={`text-[10.5px] tabular-nums shrink-0 ${probe.ok ? "text-mint" : "text-danger"}`}>
        {probe.ok ? `${probe.ms}ms` : probe.status ? `HTTP ${probe.status}` : "失败"}
      </span>
    );
  }
  if (effectiveHealth?.ewma_latency_ms != null) {
    return (
      <span
        data-line-status="healthy"
        title={`EWMA 平均延迟 ${effectiveHealth.ewma_latency_ms}ms · 成功 ${effectiveHealth.total_success} / 失败 ${effectiveHealth.total_failure}`}
        className="text-[10.5px] tabular-nums shrink-0 text-mint">
        {effectiveHealth.ewma_latency_ms}ms
      </span>
    );
  }
  return <span className="text-[10.5px] tabular-nums shrink-0 text-dim">—</span>;
}

/* 单条线路：左侧点一下即切换，右侧单独检测 / 重置 */
function Row({
  item,
  current,
  switching = false,
  probe,
  busy,
  disabled,
  nowMs,
  fetchedAtMs,
  onPick,
  onProbe,
  onReset,
}: {
  item: LineItem;
  current: boolean;
  switching?: boolean;
  probe?: LineProbe;
  busy: boolean;
  disabled: boolean;
  nowMs: number;
  fetchedAtMs: number;
  onPick: (url: string) => void;
  onProbe: (url: string) => void;
  onReset: (url: string) => void;
}) {
  const effectiveHealth = probe?.health ?? item.health;
  const penalized = !!effectiveHealth && (effectiveHealth.penalty_level > 0 || effectiveHealth.consecutive_failures > 0);
  const dotColor =
    effectiveHealth?.status === "disabled" ? "#FF453A"
      : effectiveHealth?.status === "cooling" || effectiveHealth?.status === "recovering" ? "#FFD60A"
        : probe?.ok === false ? "#FF453A"
          : (probe?.ok || effectiveHealth?.ewma_latency_ms != null) ? "#30D158"
            : "var(--p-dim)";

  return (
    <div
      className="flex items-center gap-2.5 px-3.5 py-2.5 transition-colors hover:bg-hover"
      style={switching ? { background: "var(--p-pc)" } : current ? { background: "var(--p-s2-50)" } : undefined}
    >
      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: dotColor }} />
      <button onClick={() => onPick(item.url)} disabled={disabled} className="flex-1 min-w-0 text-left pressable disabled:opacity-60">
        <div className="flex items-center gap-1.5 text-[13.5px] truncate">
          <span className={`truncate ${current ? "font-semibold text-primary" : "font-medium text-on"}`}>
            {item.name || item.host || hostOf(item.url)}
          </span>
          {switching && <span className="text-[10.5px] text-primary font-semibold shrink-0">切换中…</span>}
        </div>
        <div className="text-[11px] text-mut truncate mt-0.5">{hostOf(item.url)}</div>
      </button>
      <HealthBadge health={item.health} probe={probe} busy={busy} nowMs={nowMs} fetchedAtMs={fetchedAtMs} />
      {penalized && (
        <button
          onClick={() => onReset(item.url)}
          disabled={busy || disabled}
          title="重置该线路熔断状态"
          className="shrink-0 h-7 px-2 rounded-md text-[11.5px] font-semibold text-amber hover:bg-hover pressable disabled:opacity-50"
        >
          重置
        </button>
      )}
      <button
        onClick={() => onProbe(item.url)}
        disabled={busy || disabled}
        className="shrink-0 h-7 px-2 rounded-md text-[11.5px] font-semibold text-primary hover:bg-hover pressable disabled:opacity-50 transition-colors"
      >
        检测
      </button>
      <span className="w-4 flex items-center justify-center shrink-0">
        {switching ? <span className="w-3.5 h-3.5 spinner" /> : current ? <ICheck size={15} className="text-primary" /> : null}
      </span>
    </div>
  );
}

/* 线路选择：桌面居中弹窗，移动端底部抽屉 */
export default function LinePicker({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { toast, user, syncActiveLine, sourceEpoch } = useStoreFields("toast", "user", "syncActiveLine", "sourceEpoch");
  const [state, setState] = useState<LineState | null>(null);
  const [mirrors, setMirrors] = useState<LineItem[] | null>(null);
  const [mirrorErr, setMirrorErr] = useState("");
  const [loadingMirrors, setLoadingMirrors] = useState(false);
  const [probes, setProbes] = useState<ProbeMap>({});
  const [probing, setProbing] = useState("");
  const [switching, setSwitching] = useState("");
  const [resetting, setResetting] = useState(false);
  const [fetchedAtMs, setFetchedAtMs] = useState(() => Date.now());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const reqSeqRef = useRef(0);
  const mirrorsRef = useRef<LineItem[] | null>(null);
  mirrorsRef.current = mirrors;
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    setMirrors(null);
    setProbes({});
    setMirrorErr("");
    reqSeqRef.current += 1;
  }, [sourceEpoch]);

  useEffect(() => () => {
    reqSeqRef.current += 1;
  }, []);

  const applyState = (next: LineState) => {
    const ts = Date.now();
    setState(next);
    setFetchedAtMs(ts);
    setNowMs(ts);
    if (next.base) syncActiveLine(next.base, { clearCaches: false });
    if (next.mirrors?.length) {
      setMirrors((prev) => {
        if (!prev?.length) return next.mirrors || [];
        const healthByUrl = new Map<string, LineHealth | null | undefined>();
        for (const h of next.health || []) healthByUrl.set(h.origin, h);
        for (const m of next.mirrors || []) {
          if (m.health !== undefined) healthByUrl.set(m.url, m.health);
        }
        return prev.map((m) => (healthByUrl.has(m.url) ? { ...m, health: healthByUrl.get(m.url) } : m));
      });
    }
  };

  const readState = () => {
    const seq = ++reqSeqRef.current;
    api.lineState()
      .then((next) => {
        if (seq === reqSeqRef.current && openRef.current) applyState(next);
      })
      .catch((e) => {
        if (seq === reqSeqRef.current && openRef.current) toast((e as Error).message || "读取线路失败", "info");
      });
  };

  const readMirrors = async () => {
    const seq = reqSeqRef.current;
    setLoadingMirrors(true);
    setMirrorErr("");
    try {
      const res = await api.lineMirrors();
      if (seq !== reqSeqRef.current) return;
      setMirrors(res?.items || []);
      setFetchedAtMs(Date.now());
      setNowMs(Date.now());
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setMirrors((prev) => prev || []);
      setMirrorErr((e as Error).message || "镜像线路获取失败");
    } finally {
      if (seq === reqSeqRef.current) setLoadingMirrors(false);
    }
  };

  /* 打开弹窗读取最新健康状态，镜像优先用缓存，缺失再拉取 */
  useEffect(() => {
    if (!open) return;
    const seq = ++reqSeqRef.current;
    api.lineState()
      .then((next) => {
        if (seq !== reqSeqRef.current) return;
        applyState(next);
        if (mirrorsRef.current === null && !(next.mirrors && next.mirrors.length > 0)) {
          void readMirrors();
        }
      })
      .catch((e) => {
        if (seq === reqSeqRef.current) toast((e as Error).message || "读取线路失败", "info");
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sourceEpoch]);

  const fixedSorted = useMemo(
    () => sortItemsByHealth(state?.fixed || [], nowMs, fetchedAtMs),
    [state?.fixed, nowMs, fetchedAtMs],
  );
  const mirrorsSorted = useMemo(
    () => sortItemsByHealth(mirrors || [], nowMs, fetchedAtMs),
    [mirrors, nowMs, fetchedAtMs],
  );

  const hasCooling = useMemo(() => {
    const all = [...fixedSorted, ...mirrorsSorted];
    return all.some((it) => {
      const h = probes[it.url]?.health ?? it.health;
      return h?.status === "cooling" && liveCooldownSec(h, nowMs, fetchedAtMs) > 0;
    });
  }, [fixedSorted, mirrorsSorted, probes, nowMs, fetchedAtMs]);

  /* 冷却倒计时 1 秒实时刷新 */
  useEffect(() => {
    if (!open || !hasCooling) return undefined;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, hasCooling]);

  const hasPenalized = useMemo(() => {
    if (state?.has_penalized) return true;
    const all = [...fixedSorted, ...mirrorsSorted];
    return all.some((it) => {
      const h = probes[it.url]?.health ?? it.health;
      return !!h && (h.penalty_level > 0 || h.consecutive_failures > 0);
    });
  }, [state?.has_penalized, fixedSorted, mirrorsSorted, probes]);

  const probe = async (list: LineItem[], key: string) => {
    if (!list.length) return;
    setProbing(key);
    try {
      const res = await api.lineProbe(list.map((x) => x.url));
      setProbes((p) => {
        const next = { ...p };
        for (const r of res) next[r.url] = r;
        return next;
      });
      readState();
    } catch (e) {
      toast((e as Error).message || "检测失败", "info");
    } finally {
      setProbing("");
    }
  };

  const resetHealth = async (url?: string) => {
    if (resetting) return;
    setResetting(true);
    try {
      const next = await api.lineResetHealth(url);
      setProbes((prev) => {
        if (!url) return {};
        const copy = { ...prev };
        delete copy[url];
        return copy;
      });
      applyState(next);
      toast(url ? `已重置 ${hostOf(url)} 熔断状态` : "已重置全部线路熔断状态", "ok");
    } catch (e) {
      toast((e as Error).message || "重置熔断失败", "info");
    } finally {
      setResetting(false);
    }
  };

  const pick = async (url: string) => {
    if (switching || state?.base === url) return;
    setSwitching(url);
    try {
      const next = await api.lineSet(url);
      const changed = next !== state?.base;
      syncActiveLine(next, { sessionCleared: changed && !!user, clearCaches: changed });
      setState((s) => (s ? { ...s, base: next } : s));
      toast(
        changed && user
          ? `线路已切换到 ${hostOf(next)}，跨站点需重新登录`
          : `线路已切换到 ${hostOf(next)}`,
        "ok",
      );
    } catch (e) {
      toast((e as Error).message || "切换失败", "info");
    } finally {
      setSwitching("");
    }
  };

  const busyAll = !!probing || !!switching || resetting;

  const body = (
    <div className="flex flex-col min-h-0" style={{ maxHeight: isMobile ? "74vh" : "min(72vh, 620px)" }}>
      <div className="shrink-0 flex items-center gap-2.5 px-4 pt-3.5 pb-3 border-b border-line">
        <div className="flex-1 min-w-0">
          <div className="text-[17px] font-bold tracking-[-0.02em] text-on leading-tight">线路</div>
          <div className="text-[11px] text-mut mt-0.5 truncate">当前：{state ? hostOf(state.base) : "读取中…"}</div>
        </div>
        {hasPenalized && (
          <button
            type="button"
            onClick={() => { void resetHealth(); }}
            disabled={busyAll}
            className="h-7 px-2.5 rounded-full text-amber text-[11px] font-semibold pressable disabled:opacity-50"
            style={{ background: "var(--p-amber-15)" }}>
            {resetting ? "重置中…" : "一键重置熔断"}
          </button>
        )}
        <button onClick={onClose} aria-label="关闭" className="w-7 h-7 rounded-full flex items-center justify-center text-mut hover:text-on pressable transition-colors"
          style={{ background: "var(--p-s3-80)" }}>
          <IClose size={14} />
        </button>
      </div>

      <div className="flex-1 scroll-y px-4 pt-3 pb-5">
        <div className="flex items-center gap-2 px-0.5 mb-2">
          <span className="text-[11px] font-bold text-mut tracking-wide">固定线路</span>
          <span className="text-[10.5px] text-dim">支持登录 · 按健康与延迟排序</span>
          <button onClick={() => probe(fixedSorted, "fixed")} disabled={busyAll || !fixedSorted.length}
            className="ml-auto text-[11px] font-medium text-primary pressable disabled:opacity-50">
            {probing === "fixed" ? "检测中…" : "全部检测"}
          </button>
        </div>
        <div className="ios-grouped">
          {fixedSorted.map((it) => (
            <Row
              key={it.url}
              item={it}
              current={state?.base === it.url}
              switching={switching === it.url}
              probe={probes[it.url]}
              busy={probing === it.url || probing === "fixed"}
              disabled={busyAll}
              nowMs={nowMs}
              fetchedAtMs={fetchedAtMs}
              onPick={pick}
              onProbe={(u) => probe([{ url: u }], u)}
              onReset={(u) => { void resetHealth(u); }}
            />
          ))}
          {!fixedSorted.length && <div className="px-3.5 py-3 text-[11.5px] text-mut">读取中…</div>}
        </div>

        <div className="flex items-center gap-2 px-0.5 mt-4 mb-2">
          <span className="text-[11px] font-bold text-mut tracking-wide">镜像线路</span>
          <span className="text-[10.5px] text-dim">一般可直连 · 仅游客浏览</span>
          <div className="ml-auto flex items-center gap-3">
            {!loadingMirrors && mirrorsSorted.length > 0 && (
              <button onClick={() => probe(mirrorsSorted, "mirrors")} disabled={busyAll}
                className="text-[11px] font-medium text-primary pressable disabled:opacity-50">
                {probing === "mirrors" ? "检测中…" : `全部检测（${mirrorsSorted.length}）`}
              </button>
            )}
            <button onClick={() => { void readMirrors(); }} disabled={loadingMirrors}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-primary pressable disabled:opacity-50">
              <IRefresh size={12} />{loadingMirrors ? "获取中…" : "刷新"}
            </button>
          </div>
        </div>
        <div className="ios-grouped">
          {loadingMirrors && <div className="flex justify-center py-6"><div className="w-6 h-6 spinner" /></div>}
          {!loadingMirrors && mirrorErr && (
            <div className="px-3.5 py-3">
              <div className="text-[11.5px] text-danger">镜像线路获取失败</div>
              <div className="text-[10.5px] text-mut mt-1 break-all">{mirrorErr}</div>
            </div>
          )}
          {!loadingMirrors && !mirrorErr && mirrorsSorted.length === 0 && (
            <div className="px-3.5 py-3 text-[11px] text-mut">地址发布页里没有可用的镜像地址</div>
          )}
          {!loadingMirrors && mirrorsSorted.map((it) => (
            <Row
              key={it.url}
              item={it}
              current={state?.base === it.url}
              switching={switching === it.url}
              probe={probes[it.url]}
              busy={probing === it.url || probing === "mirrors"}
              disabled={busyAll}
              nowMs={nowMs}
              fetchedAtMs={fetchedAtMs}
              onPick={pick}
              onProbe={(u) => probe([{ url: u }], u)}
              onReset={(u) => { void resetHealth(u); }}
            />
          ))}
        </div>

        <div className="text-[10px] text-dim leading-relaxed px-1 mt-4">
          切换后立即生效，请求链路与数据模型不变。连续故障的线路将按 30 分钟 → 24 小时 → 已熔断 阶梯冷却，游客态会自动优选健康线路；已登录态仅作匿名只读兜底以保护会话。
        </div>
      </div>
    </div>
  );

  return isMobile
    ? <Sheet open={open} onClose={onClose}>{body}</Sheet>
    : <Modal open={open} onClose={onClose} width={460}>{body}</Modal>;
}
