import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cover } from "../api";
import { useStore, useStoreFields } from "../store";
import { pushOverlayBackHandler } from "../back";
import { ICheck, IClose, IHeartF, ISparkF, IStarF } from "../icons";

function useOverlayClose(open: boolean, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return undefined;
    return pushOverlayBackHandler(() => {
      onCloseRef.current();
      return true;
    });
  }, [open]);
}

/* ——— 头像 ——— */
export function Avatar({ hue = 250, icon, name, size = 40, ring = false, className = "" }: {
  hue?: number; icon?: React.ReactNode; name?: string; size?: number; ring?: boolean; className?: string;
}) {
  const inner = (
    <div className="w-full h-full rounded-full flex items-center justify-center overflow-hidden font-semibold"
      style={{ background: `hsl(${hue} 22% 30%)`, color: `hsl(${hue} 70% 88%)` }}>
      {icon ?? <span style={{ fontSize: size * 0.42 }} className="leading-none">{((name || "").replace(/^@/, "").trim()[0] || "H").toUpperCase()}</span>}
    </div>
  );
  return (
    <div className={`shrink-0 ${className}`} style={{ width: size, height: size }}>
      {ring ? <div className="w-full h-full rounded-full p-[2px] bg-primary"><div className="w-full h-full rounded-full bg-bg p-[2px]">{inner}</div></div> : inner}
    </div>
  );
}

/* ——— 底部弹层（Portal 到 body，脱离外层裁剪与层叠限制） ——— */
export function Sheet({ open, onClose, children, z = "z-[70]", rotated = false }: { open: boolean; onClose: () => void; children: React.ReactNode; z?: string; rotated?: boolean }) {
  const [render, setRender] = useState(open);
  const [dragY, setDragY] = useState(0);
  const dragRef = useRef<{ id: number; startY: number } | null>(null);
  useEffect(() => {
    if (open) setRender(true);
    else {
      setDragY(0);
      dragRef.current = null;
      const t = window.setTimeout(() => setRender(false), 230);
      return () => window.clearTimeout(t);
    }
  }, [open]);

  const panelRef = useRef<HTMLDivElement>(null);
  useOverlayClose(open, onClose);
  useEffect(() => {
    if (!open || typeof document === "undefined") return undefined;
    const prev = document.activeElement as HTMLElement | null;
    const raf = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(raf);
      if (prev && typeof prev.focus === "function" && prev.isConnected) prev.focus({ preventScroll: true });
    };
  }, [open]);

  if (!render) return null;
  const node = (
    <div className={`${rotated ? "sheet-rotated" : "fixed inset-0"} ${z}`}>
      <div className={`absolute inset-0 bg-black/45 backdrop-blur-[4px] ${open ? "a-fade" : "opacity-0 transition-opacity duration-200"}`} onClick={onClose} />
      <div ref={panelRef} role="dialog" aria-modal="true" tabIndex={-1}
        className={`absolute bottom-0 inset-x-0 mx-auto max-w-[560px] apple-glass-float border-t border-line overflow-hidden outline-none ${open ? "a-sheet" : "a-sheet-out"}`}
        style={{
          paddingBottom: rotated ? 0 : "var(--sab, 0px)",
          maxHeight: rotated ? "86dvw" : "88dvh",
          borderTopLeftRadius: "var(--r-lg)",
          borderTopRightRadius: "var(--r-lg)",
          transform: dragY > 0 ? `translateY(${dragY}px)` : undefined,
          transition: dragRef.current ? "none" : "transform 220ms var(--ease-spring)",
        }}>
        <div
          className="pt-2.5 pb-2 flex justify-center cursor-grab active:cursor-grabbing"
          style={{ touchAction: "none" }}
          onPointerDown={(e) => {
            if (rotated || e.button !== 0) return;
            dragRef.current = { id: e.pointerId, startY: e.clientY };
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
          }}
          onPointerMove={(e) => {
            if (dragRef.current?.id !== e.pointerId) return;
            setDragY(Math.max(0, e.clientY - dragRef.current.startY));
          }}
          onPointerUp={(e) => {
            if (dragRef.current?.id !== e.pointerId) return;
            const dy = e.clientY - dragRef.current.startY;
            dragRef.current = null;
            if (dy > 90) onClose();
            else setDragY(0);
          }}
          onPointerCancel={() => { dragRef.current = null; setDragY(0); }}
        >
          <div className="w-9 h-[4.5px] rounded-full" style={{ background: "var(--p-dim-70)" }} />
        </div>
        {children}
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}

/* ——— 居中弹窗 ——— */
export function Modal({ open, onClose, children, width = 340 }: { open: boolean; onClose: () => void; children: React.ReactNode; width?: number }) {
  const [render, setRender] = useState(open);
  useEffect(() => {
    if (open) setRender(true);
    else { const t = window.setTimeout(() => setRender(false), 200); return () => window.clearTimeout(t); }
  }, [open]);

  const panelRef = useRef<HTMLDivElement>(null);
  useOverlayClose(open, onClose);
  useEffect(() => {
    if (!open || typeof document === "undefined") return undefined;
    const prev = document.activeElement as HTMLElement | null;
    const raf = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(raf);
      if (prev && typeof prev.focus === "function" && prev.isConnected) prev.focus({ preventScroll: true });
    };
  }, [open]);

  if (!render) return null;
  const node = (
    <div className="fixed inset-0 z-[55] flex items-center justify-center p-6">
      <div className={`absolute inset-0 bg-black/45 backdrop-blur-md ${open ? "a-fade" : "opacity-0 transition-opacity"}`} onClick={onClose} />
      <div ref={panelRef} role="dialog" aria-modal="true" tabIndex={-1}
        className={`relative apple-glass-float border border-line rounded-(--r-lg) overflow-hidden outline-none ${open ? "a-scale-in" : "opacity-0 scale-95 transition-all"}`} style={{ width, maxWidth: "100%" }}>
        {children}
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}

/* ——— 开关 ——— */
export function Toggle({ on, onChange, label, disabled = false }: { on: boolean; onChange: (b: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={() => onChange(!on)} aria-pressed={on} aria-label={label}
      className={`relative w-[46px] h-[28px] rounded-full transition-colors duration-200 disabled:opacity-50 disabled:cursor-wait ${on ? "bg-mint" : "bg-s4"}`}>
      <span className={`absolute top-[2px] left-0 w-[24px] h-[24px] rounded-full bg-white shadow-[0_2px_6px_rgba(0,0,0,0.26),0_0.5px_1px_rgba(0,0,0,0.14)] transition-transform duration-200 ${on ? "translate-x-[20px]" : "translate-x-[2px]"}`} />
    </button>
  );
}

/* ——— Apple 原生抬升滑块分段控件 ——— */
export function SegmentedControl<T extends string | number>({
  value,
  options,
  onChange,
  className = "",
  ariaLabel,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <div role="tablist" aria-label={ariaLabel} className={`apple-seg ${className}`}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="tab"
          aria-selected={value === opt.value}
          onClick={() => onChange(opt.value)}
          className="apple-seg-item pressable"
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/* ——— 空状态 ——— */
export function Empty({ icon, title, sub, action, onAction }: {
  icon: React.ReactNode; title: string; sub?: string; action?: string; onAction?: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center py-16 px-8 text-center a-rise">
      <div className="w-14 h-14 rounded-[18px] bg-s2 border border-line elev-1 text-primary flex items-center justify-center mb-4">{icon}</div>
      <div className="text-[15.5px] font-semibold tracking-[-0.015em] text-on">{title}</div>
      {sub && <div className="text-[12.5px] text-mut mt-1.5 leading-relaxed max-w-xs">{sub}</div>}
      {action && (
        <button onClick={onAction} className="mt-5 px-6 h-10 rounded-full bg-primary text-on-primary text-[13px] font-semibold pressable">{action}</button>
      )}
    </div>
  );
}

/* ——— 键帽 ——— */
export function Kbd({ children }: { children: React.ReactNode }) {
  return <span className="inline-flex items-center justify-center min-w-[22px] h-[22px] px-1.5 rounded-(--r-ctl) bg-s4 text-[11px] font-semibold text-on-85 elev-1">{children}</span>;
}

/* ——— Toast ——— */
export function ToastHost() {
  const { toasts } = useStoreFields("toasts");
  return (
    <div className="absolute inset-x-0 z-[80] flex flex-col items-center gap-2 pointer-events-none px-6" style={{ bottom: "calc(var(--sab, 0px) + 96px)" }}>
      {toasts.map((t) => (
        <div key={t.id} className="a-toast pointer-events-auto flex items-center gap-2.5 max-w-full apple-glass-float border border-line rounded-full pl-3.5 pr-4 py-2">
          {t.icon === "ok" && <ICheck size={16} className="text-mint shrink-0" />}
          {t.icon === "heart" && <IHeartF size={16} className="text-primary shrink-0" />}
          {t.icon === "star" && <IStarF size={16} className="text-amber shrink-0" />}
          {t.icon === "info" && <ISparkF size={15} className="text-primary shrink-0" />}
          <span className="text-[13px] text-on truncate">{t.msg}</span>
        </div>
      ))}
    </div>
  );
}

/* ——— 长按 ——— */
export function useLongPress(cb: (e: { clientX: number; clientY: number }) => void, ms = 480) {
  const timer = useRef<number | undefined>(undefined);
  const resetTimer = useRef<number | undefined>(undefined);
  const start = useRef({ x: 0, y: 0 });
  const fired = useRef(false);
  const winCleanupRef = useRef<(() => void) | null>(null);
  const clear = () => { window.clearTimeout(timer.current); };
  const armAutoReset = () => {
    window.clearTimeout(resetTimer.current);
    winCleanupRef.current?.();
    const cleanup = () => {
      window.removeEventListener("pointerup", onWinUp, true);
      window.removeEventListener("pointercancel", onWinUp, true);
      if (winCleanupRef.current === cleanup) winCleanupRef.current = null;
    };
    const onWinUp = () => {
      cleanup();
      resetTimer.current = window.setTimeout(() => { fired.current = false; }, 120);
    };
    winCleanupRef.current = cleanup;
    window.addEventListener("pointerup", onWinUp, true);
    window.addEventListener("pointercancel", onWinUp, true);
  };
  useEffect(() => () => {
    winCleanupRef.current?.();
    window.clearTimeout(timer.current);
    window.clearTimeout(resetTimer.current);
  }, []);
  return {
    onPointerDown: (e: React.PointerEvent) => {
      window.clearTimeout(resetTimer.current);
      fired.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      const { clientX, clientY } = e;
      timer.current = window.setTimeout(() => {
        fired.current = true;
        armAutoReset();
        cb({ clientX, clientY });
      }, ms);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (Math.abs(e.clientX - start.current.x) > 10 || Math.abs(e.clientY - start.current.y) > 10) clear();
    },
    onPointerUp: clear,
    onPointerCancel: () => { clear(); fired.current = false; },
    onPointerLeave: clear,
    onClickCapture: (e: React.MouseEvent) => { if (fired.current) { e.stopPropagation(); e.preventDefault(); fired.current = false; } },
    onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); cb({ clientX: e.clientX, clientY: e.clientY }); },
  };
}

/* ——— 关闭按钮 ——— */
export function CloseBtn({ onClick }: { onClick: () => void }) {
  return (
    <button onClick={onClick} aria-label="关闭" className="w-7 h-7 rounded-full flex items-center justify-center text-mut pressable hover:text-on"
      style={{ background: "var(--p-s3-80)" }}>
      <IClose size={14} />
    </button>
  );
}

/* ——— 图片（骨架 + 渐显，自动走本地解密代理，换源/代理就绪自动重置；已缓存命中立即显影） ——— */
export function Img({ src, alt = "", className = "", eager = false, raw = false }: {
  src: string; alt?: string; className?: string; eager?: boolean; raw?: boolean;
}) {
  const mediaBase = useStore((s) => s.mediaBase);
  const imgRef = useRef<HTMLImageElement>(null);
  const [ok, setOk] = useState(false);
  const [err, setErr] = useState(false);
  const url = raw ? src : (mediaBase ? cover(src) : "");
  const waitingProxy = !raw && !!src && !mediaBase;

  useLayoutEffect(() => {
    setErr(!src);
    const el = imgRef.current;
    if (el && url && el.complete && el.naturalWidth > 0) {
      setOk(true);
    } else {
      setOk(false);
    }
  }, [url, src]);

  return (
    <div className={`absolute inset-0 overflow-hidden ${className}`}>
      {!ok && (!err || waitingProxy) && <div className="absolute inset-0 shimmer" />}
      {err && !waitingProxy && (
        <div className="absolute inset-0 bg-s3 flex items-center justify-center text-dim text-[10px]">
          暂无封面
        </div>
      )}
      {url && (
        <img ref={imgRef} src={url} alt={alt} loading={eager ? "eager" : "lazy"} decoding="async" onLoad={() => setOk(true)} onError={() => setErr(true)}
          className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-300 ${ok ? "opacity-100" : "opacity-0"}`} draggable={false} />
      )}
    </div>
  );
}
/* ——— 右侧停靠面板（桌面评论/选集） ——— */
export function DockPanel({ open, onClose, children, width = 372 }: {
  open: boolean; onClose: () => void; children: React.ReactNode; width?: number;
}) {
  const [render, setRender] = useState(open);
  useEffect(() => {
    if (open) setRender(true);
    else { const t = window.setTimeout(() => setRender(false), 230); return () => window.clearTimeout(t); }
  }, [open]);

  useOverlayClose(open, onClose);

  if (!render) return null;
  return (
    <div className="absolute inset-0 z-40 pointer-events-none">
      <div className={`absolute inset-0 bg-black/35 pointer-events-auto ${open ? "a-fade" : "opacity-0 transition-opacity duration-200"}`} onClick={onClose} />
      <div className={`desktop-dock absolute right-0 top-0 bottom-0 pointer-events-auto flex flex-col ${open ? "a-panel-in" : "a-panel-out"}`}
        role="dialog" aria-label="侧边面板" style={{ width, maxWidth: "88%" }}>
        {children}
      </div>
    </div>
  );
}

/* ——— 图片放大预览 Lightbox（供正文与吃瓜详情复用） ——— */
export function ImageLightbox({ src, alt = "", onClose }: { src: string | null; alt?: string; onClose: () => void }) {
  useOverlayClose(Boolean(src), onClose);

  if (!src) return null;
  const node = (
    <div
      role="dialog"
      aria-label="图片预览"
      onClick={onClose}
      className="fixed inset-0 z-[90] bg-black/90 backdrop-blur-md flex items-center justify-center p-4 a-fade"
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭图片预览"
        className="absolute right-4 w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 border border-white/15 flex items-center justify-center text-white pressable"
        style={{ top: "calc(var(--sat, 0px) + 12px)" }}
      >
        <IClose size={18} />
      </button>
      <img
        src={src}
        alt={alt}
        onClick={(e) => e.stopPropagation()}
        className="max-w-full max-h-[88dvh] object-contain rounded-xl shadow-2xl a-scale-in select-none"
        draggable={false}
      />
    </div>
  );
  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}
