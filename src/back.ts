/** 全局返回拦截：支持按栈顶优先消费（面板、浮层、全屏优先，未消费则走导航栈）。 */
export type Handler = () => boolean;
export type BackHandlerOptions = {
  overlay?: boolean;
};

type BackEntry = {
  handler: Handler;
  overlay: boolean;
  legacy?: boolean;
};

const entries: BackEntry[] = [];

/** 压入一个返回拦截器，返回幂等的清理函数 */
export function pushBackHandler(h: Handler, opts?: BackHandlerOptions): () => void {
  const entry: BackEntry = { handler: h, overlay: Boolean(opts?.overlay) };
  entries.push(entry);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const idx = entries.lastIndexOf(entry);
    if (idx >= 0) entries.splice(idx, 1);
  };
}

/** 压入浮层返回拦截器（Modal / Sheet / DockPanel / ImageLightbox） */
export function pushOverlayBackHandler(h: Handler): () => void {
  return pushBackHandler(h, { overlay: true });
}

/** 当前是否存在打开中的浮层 */
export function hasOpenOverlay(): boolean {
  return entries.some((entry) => entry.overlay);
}

/** 兼容旧代码单个 handler 设置（仅替换或清理 legacy 项，不影响 pushBackHandler） */
export function setBackHandler(h: Handler | null) {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].legacy) entries.splice(i, 1);
  }
  if (h) {
    entries.push({ handler: h, overlay: false, legacy: true });
  }
}

/** 返回 true 表示已被消费（不再退栈） */
export function runBack(): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    try {
      if (entries[i].handler()) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}