import { useEffect, useRef, useState } from "react";
import { api, isMobile } from "../api";
import type { User } from "../types";
import { useStoreFields } from "../store";
import { Modal, Sheet } from "./ui";
import { IClose, ILogin } from "../icons";

export default function LoginModal() {
  const { loginOpen, setLoginOpen, setUser, toast, restPoolAvailable } = useStoreFields("loginOpen", "setLoginOpen", "setUser", "toast", "restPoolAvailable");
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const userInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const submitSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!loginOpen) {
      setPassword("");
      setErr("");
      return undefined;
    }
    const raf = requestAnimationFrame(() => userInputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [loginOpen]);

  const submit = async () => {
    if (!restPoolAvailable) { setErr("当前空间不支持账号登录"); return; }
    if (!username.trim() || !password) { setErr("请输入账号与密码"); return; }
    const reqCycle = ++submitSeqRef.current;
    setBusy(true);
    setErr("");
    try {
      const res = mode === "login"
        ? await api.login(username.trim(), password)
        : await api.register(username.trim(), password, email.trim());
      if (!mountedRef.current || reqCycle !== submitSeqRef.current) return;
      setUser(res.user as User);
      setPassword("");
      setLoginOpen(false);
      toast(mode === "login" ? `欢迎回来，${(res.user as User)?.nickname || username}` : "注册成功", "ok");
    } catch (e) {
      if (!mountedRef.current || reqCycle !== submitSeqRef.current) return;
      setErr((e as Error).message || "操作失败");
    } finally {
      if (mountedRef.current && reqCycle === submitSeqRef.current) setBusy(false);
    }
  };

  /* 移动端用底部抽屉，桌面端用居中弹窗 */
  const body = (
    <div className="p-5">
      <div className="flex items-center gap-2 mb-3">
        <span className="w-8 h-8 rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center"><ILogin size={16} /></span>
        <span className="text-[15px] font-bold text-on">{mode === "login" ? "登录 GuoPlay" : "注册 GuoPlay"}</span>
        <button type="button" aria-label="关闭" onClick={() => setLoginOpen(false)} className="ml-auto w-7 h-7 rounded-full bg-s3 hover:bg-s4 flex items-center justify-center text-mut hover:text-on pressable">
          <IClose size={13} />
        </button>
      </div>

      <div className="flex bg-s4 rounded-(--r-ctl) p-1 mb-3">
        {([["login", "登录"], ["register", "注册"]] as const).map(([k, l]) => (
          <button key={k} onClick={() => { setMode(k); setPassword(""); setErr(""); }}
            className={`flex-1 h-8 rounded-(--r-ctl) text-[12px] font-semibold pressable ${mode === k ? "bg-primary text-on-primary" : "text-mut"}`}>{l}</button>
        ))}
      </div>

      <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="flex flex-col gap-2.5">
        <input ref={userInputRef} value={username} onChange={(e) => setUsername(e.target.value)} placeholder="账号" autoComplete="username"
          className="h-10 px-3.5 rounded-(--r-sm) bg-s2 border border-line text-[13px] text-on placeholder-mut outline-none focus:border-primary transition-colors" />
        <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" placeholder="密码" autoComplete={mode === "login" ? "current-password" : "new-password"}
          className="h-10 px-3.5 rounded-(--r-sm) bg-s2 border border-line text-[13px] text-on placeholder-mut outline-none focus:border-primary transition-colors" />
        {mode === "register" && (
          <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="邮箱（可选）" autoComplete="email"
            className="h-10 px-3.5 rounded-(--r-sm) bg-s2 border border-line text-[13px] text-on placeholder-mut outline-none focus:border-primary transition-colors" />
        )}
        {err && <div role="alert" className="text-[11.5px] text-danger">{err}</div>}
        <button type="submit" disabled={busy}
          className="h-10 rounded-(--r-ctl) bg-primary text-on-primary text-[13px] font-semibold pressable disabled:opacity-60">
          {busy ? "处理中…" : mode === "login" ? "登录" : "注册并登录"}
        </button>
      </form>
      <p className="text-[10.5px] text-dim mt-3 leading-relaxed">
        使用当前数据源的账号登录。登录、注册仅支持配置中显式信任的线路；镜像线路请以游客浏览。
      </p>
    </div>
  );

  return isMobile
    ? <Sheet open={loginOpen} onClose={() => setLoginOpen(false)}>{body}</Sheet>
    : <Modal open={loginOpen} onClose={() => setLoginOpen(false)} width={360}>{body}</Modal>;
}
