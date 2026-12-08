import { useEffect, useRef, useState } from "react";
import type { SourceProfileSpace } from "../api";
import { useStoreFields } from "../store";
import { Modal } from "./ui";
import { IBack, ICheck, IChevR, ILockF } from "../icons";

export default function SpaceSwitchModal({
  open,
  onClose,
  targetId,
  intent = "switch",
}: {
  open: boolean;
  onClose: () => void;
  targetId?: string;
  intent?: "switch" | "setpin";
}) {
  const { sourceProfile, sourceProfileReady, activeSpaceId, switchSpace, setSpacePin, push } = useStoreFields(
    "sourceProfile", "sourceProfileReady", "activeSpaceId", "switchSpace", "setSpacePin", "push",
  );
  const [target, setTarget] = useState<SourceProfileSpace | null>(null);
  const [mode, setMode] = useState<"switch" | "setpin">("switch");
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const wasOpenRef = useRef(false);
  const targetIdRef = useRef<string | undefined>(undefined);
  const intentRef = useRef(intent);
  const pinInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current || targetIdRef.current !== targetId || intentRef.current !== intent;
    wasOpenRef.current = true;
    targetIdRef.current = targetId;
    intentRef.current = intent;

    if (justOpened) {
      const initial = sourceProfile?.spaces.find((space) => space.id === targetId) ?? null;
      setTarget(initial);
      setMode(intent === "setpin" || (initial?.locked && !initial.pinSet) ? "setpin" : "switch");
      setPin("");
      setConfirmPin("");
      setError("");
      return;
    }

    // 弹窗保持打开期间若 sourceProfile 刷新（如 setSpacePin 后），同步当前 target 元数据而不重置输入与错误态
    setTarget((prev) => {
      if (!prev) return null;
      return sourceProfile?.spaces.find((space) => space.id === prev.id) ?? null;
    });
  }, [open, targetId, intent, sourceProfile]);

  const switchTo = async (space: SourceProfileSpace, value?: string) => {
    setBusy(true);
    setError("");
    try {
      await switchSpace(space.id, value);
      onClose();
    } catch (e) {
      setError((e as Error).message || "切换空间失败");
      if (space.locked) {
        setPin("");
        requestAnimationFrame(() => pinInputRef.current?.focus());
      }
    } finally {
      setBusy(false);
    }
  };

  const choose = (space: SourceProfileSpace) => {
    if (busy || space.id === activeSpaceId) return;
    setTarget(space);
    setPin("");
    setConfirmPin("");
    setError("");
    if (space.locked && !space.pinSet) {
      setMode("setpin");
      return;
    }
    if (space.locked) {
      setMode("switch");
      return;
    }
    void switchTo(space);
  };

  const submitPin = async () => {
    if (busy || !target) return;
    if (mode === "setpin") {
      if (!/^[\x21-\x7e]{4,32}$/.test(pin)) {
        setError("PIN 需要为 4 到 32 位非空白字符");
        return;
      }
      if (pin !== confirmPin) {
        setError("两次输入的 PIN 不一致");
        return;
      }
      setBusy(true);
      setError("");
      try {
        await setSpacePin(target.id, pin);
      } catch (e) {
        setError((e as Error).message || "PIN 设置失败");
        setBusy(false);
        return;
      }
      try {
        await switchSpace(target.id, pin);
        onClose();
      } catch (e) {
        // PIN 已设置成功但后续切换失败时，切回解锁模式避免用户卡在重复设密状态
        setMode("switch");
        setConfirmPin("");
        setError((e as Error).message || "PIN 已设置，但切换空间失败，请输入 PIN 解锁");
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!pin) {
      setError("请输入该空间的 PIN");
      return;
    }
    await switchTo(target, pin);
  };

  useEffect(() => {
    if (!open || !target) return undefined;
    const raf = requestAnimationFrame(() => pinInputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open, target, mode]);

  const handleClose = () => {
    if (!busy) onClose();
  };

  const title = target
    ? mode === "setpin" ? `设置「${target.name}」PIN` : `进入「${target.name}」`
    : "切换空间";

  return (
    <Modal open={open} onClose={handleClose} width={380}>
      <div className="p-5">
        <div className="flex items-center gap-2.5">
          {target && !targetId && (
            <button type="button" disabled={busy} onClick={() => { setTarget(null); setMode("switch"); setPin(""); setConfirmPin(""); setError(""); }}
              className="w-7 h-7 rounded-full bg-s2 hover:bg-s3 text-mut hover:text-on flex items-center justify-center pressable transition-colors disabled:opacity-50" aria-label="返回空间列表"><IBack size={15} /></button>
          )}
          <div className="text-[16px] font-bold text-on leading-tight">{title}</div>
        </div>

        {!sourceProfileReady ? (
          <div className="text-[12px] text-mut py-8 text-center">正在读取空间配置…</div>
        ) : !sourceProfile?.configured ? (
          <div className="mt-3.5">
            <div className="rounded-xl bg-s2 border border-line px-3.5 py-3 text-[12px] text-mut leading-relaxed">
              尚未导入数据源。请先到设置 → 数据源导入 source-profile.json。
            </div>
            <div className="flex gap-2.5 mt-4">
              <button type="button" onClick={onClose} className="flex-1 h-10 rounded-xl bg-s2 border border-line text-[12.5px] font-medium text-on hover:bg-s3 pressable transition-colors">关闭</button>
              <button type="button" onClick={() => { onClose(); push({ kind: "settings" }); }}
                className="flex-1 h-10 rounded-xl bg-primary text-[12.5px] font-bold text-on-primary pressable">
                去设置导入
              </button>
            </div>
          </div>
        ) : target ? (
          <div className="mt-4">
            <div className="rounded-xl bg-s2 border border-line px-3.5 py-2.5 text-[12px] text-mut leading-relaxed">
              {mode === "setpin"
                ? "为启用了密码锁的空间设置 4 到 32 位 PIN。设置完成后会进入该空间。"
                : "该空间已启用密码锁，请输入 PIN。收藏、进度、历史和搜索记录按空间独立保存。"}
            </div>
            <input
              ref={pinInputRef}
              type="password"
              enterKeyHint={mode === "setpin" ? "next" : "done"}
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void submitPin(); }}
              placeholder={mode === "setpin" ? "设置 PIN" : "输入 PIN"}
              autoComplete="off"
              className="w-full mt-3 h-10 px-3.5 rounded-xl bg-s2 border border-line text-[13px] text-on placeholder-dim outline-none focus:border-primary transition-colors"
            />
            {mode === "setpin" && (
              <input
                type="password"
                value={confirmPin}
                onChange={(e) => setConfirmPin(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void submitPin(); }}
                placeholder="再次输入 PIN"
                autoComplete="off"
                className="w-full mt-2.5 h-10 px-3.5 rounded-xl bg-s2 border border-line text-[13px] text-on placeholder-dim outline-none focus:border-primary transition-colors"
              />
            )}
            {error && <div role="alert" className="text-[11.5px] text-danger mt-2">{error}</div>}
            <div className="flex gap-2.5 mt-4">
              <button type="button" disabled={busy} onClick={handleClose} className="flex-1 h-10 rounded-xl bg-s2 border border-line text-[12.5px] font-medium text-on hover:bg-s3 pressable transition-colors disabled:opacity-50">取消</button>
              <button type="button" disabled={busy} onClick={() => void submitPin()}
                className="flex-1 h-10 rounded-xl bg-primary text-[12.5px] font-bold text-on-primary pressable disabled:opacity-60">
                {busy ? "处理中…" : mode === "setpin" ? "设置并进入" : "解锁进入"}
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-3.5 divide-y divide-line rounded-xl bg-s2 border border-line overflow-hidden">
            {sourceProfile.spaces.map((space) => {
              const active = space.id === activeSpaceId;
              return (
                <button key={space.id} type="button" onClick={() => choose(space)}
                  className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable hover:bg-s3 transition-colors">
                  <span className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 ${
                    active ? "bg-pc text-on-pc" : "bg-s3 border border-line text-mut"
                  }`}>
                    {space.locked ? <ILockF size={14} /> : <IChevR size={14} />}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block text-[13px] font-semibold text-on truncate">{space.name}</span>
                    <span className="block text-[11px] text-mut mt-0.5">
                      {space.providerType === "standard-content" ? "标准内容服务" : "多线路容灾"} · {space.uiMode === "feed" ? "刷剧" : "选剧"} · {space.locked ? (space.pinSet ? "已设 PIN" : "待设 PIN") : "免密"}
                    </span>
                  </span>
                  {active ? <ICheck size={16} className="text-primary shrink-0" /> : <IChevR size={15} className="text-mut shrink-0" />}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
