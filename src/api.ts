import { invoke } from "@tauri-apps/api/core";
import type {
  CommentPage, Detail, Paged, PlayInfo, Post, RankItem, User, VideoCard,
} from "./types";
import {
  sanitizeDetail,
  sanitizePlayInfo,
  sanitizePost,
  sanitizePosts,
  sanitizeRankItems,
  sanitizeVideoCards,
} from "./schemas";

/* ── 运行环境 ───────────────────────────────────────────── */

/** 应用版本（构建时由 vite.config.ts 从 package.json 注入） */
export const APP_VERSION = __APP_VERSION__;

const ua = navigator.userAgent;
/** iPhone 的 UA 也带「like Mac OS X」，必须先于 macOS 判断；iPadOS 默认伪装成 Mac，用触点数区分。 */
export const isIos =
  /iPhone|iPad|iPod/i.test(ua) ||
  (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) ||
  (typeof navigator.platform === "string" && navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const isAndroid = /Android/i.test(ua);
export const isMacos = !isIos && /Macintosh|Mac OS X/i.test(ua);
export const isLinux = !isAndroid && !isIos && /Linux/i.test(ua);
export const platform: "android" | "ios" | "windows" | "macos" | "linux" =
  isAndroid ? "android" : isIos ? "ios" : isMacos ? "macos" : isLinux ? "linux" : "windows";
/** 移动端（安卓 / iOS）共用触屏界面 */
export const isMobile = isAndroid || isIos;

export type MediaProxyConfig = {
  mode: "http" | "legacy";
  origin: string;
  base: string;
};

/** 旧自定义协议地址（仅作绑定失败/降级兜底；主路径已迁至 127.0.0.1:<port>/<token>）。 */
const LEGACY_LOCAL = isMacos || isIos || isLinux ? "guoplay://localhost" : "http://guoplay.localhost";

let mediaProxyOrigin = "";
let mediaProxyBase = "";
let mediaProxyReady = false;

/** 由 app_boot / media_proxy_config 注入当前进程随机端口与启动 Token 基址。 */
export function setMediaProxy(cfg: Partial<MediaProxyConfig> | null | undefined): void {
  if (cfg && typeof cfg.base === "string" && cfg.base.trim()) {
    const base = cfg.base.trim().replace(/\/+$/, "");
    let origin = typeof cfg.origin === "string" ? cfg.origin.trim().replace(/\/+$/, "") : "";
    if (!origin) {
      try {
        origin = new URL(base).origin;
      } catch {
        origin = "";
      }
    }
    mediaProxyOrigin = origin;
    mediaProxyBase = base;
    mediaProxyReady = true;
    return;
  }
  mediaProxyOrigin = LEGACY_LOCAL;
  mediaProxyBase = LEGACY_LOCAL;
  mediaProxyReady = true;
}

export const getMediaBase = () => mediaProxyBase;
export const getMediaOrigin = () => mediaProxyOrigin;
export const isMediaReady = () => mediaProxyReady;

/** 语义判断：是否为本地代理的 /seg 或 /hls 路由。 */
export const isSegmentUrl = (url: string) => /\/seg\?(?:.*&)?u=/.test(url);
export const isPlaylistUrl = (url: string) => /\/hls\?(?:.*&)?u=/.test(url);

/** src 是否已是本地代理地址（避免在详情页把代理地址再包一层）。 */
export const isLocalMedia = (src: string) => {
  if (!src) return false;
  if (mediaProxyBase && src.startsWith(`${mediaProxyBase}/`)) return true;
  return src.startsWith("http://guoplay.localhost/") || src.startsWith("guoplay://localhost/");
};

function normalizeExternalMediaUrl(raw?: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  if (s.startsWith("//")) return `https:${s}`;
  return s;
}

/** 封面：经本地代理 AES 解密并缓存；已代理或 data:/blob: 地址直接返回。 */
export const cover = (url?: string, _w = 480) => {
  const norm = normalizeExternalMediaUrl(url);
  if (!norm) return "";
  if (isLocalMedia(norm) || norm.startsWith("data:") || norm.startsWith("blob:")) return norm;
  return mediaProxyBase ? `${mediaProxyBase}/img?u=${encodeURIComponent(norm)}` : "";
};

/** 播放列表：经本地代理改写分片地址，规避 CORS 与防盗链。 */
export const playlist = (url: string) => {
  const norm = normalizeExternalMediaUrl(url);
  if (!norm) return "";
  if (isLocalMedia(norm)) return norm;
  return mediaProxyBase ? `${mediaProxyBase}/hls?u=${encodeURIComponent(norm)}` : "";
};

function redactProxyUrl(raw: string): string {
  return mediaProxyBase ? raw.split(mediaProxyBase).join("[local-proxy]") : raw;
}

/* ── 调用封装 ───────────────────────────────────────────── */

/** 写一行到应用数据目录 debug.log（用户反馈「打不开」时要的就是它） */
export const logLine = (msg: string) => invoke("debug_log", { msg }).catch(() => {});

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return (await invoke(cmd, args)) as T;
  } catch (e) {
    const msg = typeof e === "string" ? e : (e instanceof Error && e.message ? e.message : "请求失败，请检查网络");
    // 落盘完整错误链（dns error / connection refused / 证书错误…），toast 只显示截断版
    logLine(`[api] ${cmd} → ${msg}`);
    const status = /^HTTP (\d{3})\b/.exec(msg)?.[1];
    if (status) {
      throw new Error(`服务器请求失败（HTTP ${status}），请稍后重试或在设置中切换线路`);
    }
    throw new Error(msg.length > 280 ? `${msg.slice(0, 280)}…` : msg);
  }
}

/* ── 接口 ───────────────────────────────────────────────── */

export const api = {
  boot: () =>
    call<{
      user: User | null;
      logged_in: boolean;
      base: string;
      line_health?: LineHealth | null;
      strict_security?: boolean;
      cli_relaxed?: boolean;
      media_proxy?: MediaProxyConfig;
      source_profile?: SourceProfileState;
    }>("app_boot"),
  mediaProxyConfig: () => call<MediaProxyConfig>("media_proxy_config"),
  sourceProfileState: () => call<SourceProfileState>("source_profile_state"),
  sourceProfileExport: () => call<string>("source_profile_export"),
  sourceProfileImport: (text: string) => call<SourceProfileState>("source_profile_import", { text }),
  spaceSwitch: (spaceId: string, pin?: string) =>
    call<SourceProfileState>("space_switch", { spaceId, pin: pin ?? null }),
  spaceSetPin: (spaceId: string, pin: string, currentPin?: string) =>
    call<SourceProfileState>("space_set_pin", { spaceId, pin, currentPin: currentPin ?? null }),
  securitySet: (strict: boolean) => call<boolean>("security_set", { strict }),
  login: (username: string, password: string) =>
    call<{ user: User }>("api_login", { username, password }),
  register: (username: string, password: string, email = "") =>
    call<{ user: User }>("api_register", { username, password, email }),
  logout: () => call<{ ok: boolean }>("api_logout"),
  me: () => call<User>("api_me"),

  feed: async (page = 1, size = 20) => {
    const raw = await call<Paged<VideoCard>>("api_feed", { page, size });
    return sanitizeVideoCards(raw);
  },
  category: async (cate: string, page = 1, size = 20) => {
    const raw = await call<Paged<VideoCard>>("api_category", { cate, page, size });
    return sanitizeVideoCards(raw);
  },
  rank: async (kind: "hot" | "recommend" | "potential") => {
    const raw = await call<{ type: string; items: RankItem[] }>("api_rank", { kind });
    return { type: raw?.type || kind, items: sanitizeRankItems(raw?.items) };
  },
  search: async (q: string, page = 1, size = 20) => {
    const raw = await call<{ items: VideoCard[]; pagination: Paged<VideoCard>["pagination"]; keyword: string }>(
      "api_search", { q, page, size },
    );
    const sanitized = sanitizeVideoCards({ items: raw?.items, pagination: raw?.pagination });
    return {
      keyword: raw?.keyword || q,
      items: sanitized.items,
      pagination: sanitized.pagination,
    };
  },
  posts: async (page = 1, size = 20) => {
    const raw = await call<Paged<Post>>("api_posts", { page, size });
    return sanitizePosts(raw);
  },
  post: async (id: number) => {
    const raw = await call<Post & { content?: string; video_url?: string }>("api_post", { id });
    return sanitizePost(raw);
  },

  video: async (id: number) => {
    const raw = await call<Detail>("api_video", { id });
    return sanitizeDetail(raw);
  },
  play: async (id: number, ep: number) => {
    const raw = await call<PlayInfo>("api_play", { id, ep });
    return sanitizePlayInfo(raw);
  },

  comments: (id: number, ep: number, page = 1, size = 20) =>
    call<CommentPage>("api_comments", { id, ep, page, size }),
  commentSend: (id: number, ep: number, text: string, replyId?: number) =>
    call<unknown>("api_comment_send", { id, ep, text, replyId: replyId ?? null }),

  clearCache: (scope: "all" | "images" | "media" | "logs" = "all") =>
    call<void>("cache_clear", { scope }),
  cacheStats: () => call<CacheStats>("cache_stats"),
  prewarmEpisode: (id: number, ep: number) =>
    invoke<void>("prewarm_episode", { id, ep }).catch(() => {}),
  netDiag: () => call<Record<string, unknown>>("net_diag"),
  postLike: (id: number, on: boolean) => call<unknown>("api_post_like", { id, on }),
  postCollect: (id: number, on: boolean) => call<unknown>("api_post_collect", { id, on }),
  postComments: (id: number, page: number, size: number) => call<CommentPage>("api_post_comments", { id, page, size }),
  like: (id: number, ep: number, on: boolean) => call<unknown>("api_like", { id, ep, on }),
  collect: (id: number, on: boolean) => call<unknown>("api_collect", { id, on }),
  follow: (uid: number, on: boolean) => call<unknown>("api_follow", { uid, on }),

  /* 线路（数据源）：来自当前空间的外部配置，镜像线路按需从地址发布页拉取，支持阶梯熔断与智能换线 */
  lineState: () => call<LineState>("line_state"),
  lineSet: (url: string) => call<string>("line_set", { url }),
  lineMirrors: () => call<LineMirrors>("line_mirrors"),
  lineProbe: (urls: string[]) => call<LineProbe[]>("line_probe", { urls }),
  lineFailover: (failedUrl?: string, reason?: string) =>
    call<LineFailoverResult>("line_failover", {
      failedUrl: failedUrl ?? null,
      reason: reason ?? null,
    }),
  lineResetHealth: (url?: string) =>
    call<LineState>("line_reset_health", { url: url ?? null }),

  /* 更新检查：对比 GitHub Release 的 tag */
  checkUpdate: () => call<UpdateInfo>("check_update"),
  openUrl: (url: string) => call<void>("open_url", { url }),
};

export type SourceProfileSpace = {
  id: string;
  name: string;
  uiMode: "hall" | "feed";
  theme: "dark" | "light" | "amoled";
  locked: boolean;
  pinSet: boolean;
  providerType: "standard-content" | "rest-pool";
  baseUrl?: string;
  lineCount: number;
};
export type SourceProfileState = {
  configured: boolean;
  activeSpaceId: string;
  spaces: SourceProfileSpace[];
};

export type SpaceChangedEvent = {
  spaceId: string;
  uiMode: "hall" | "feed";
  theme: "dark" | "light" | "amoled";
  providerType: "" | "standard-content" | "rest-pool";
  base: string;
  sessionCleared: boolean;
};

export type CacheStats = {
  images: { count: number; bytes: number };
  media: { count: number; bytes: number };
  logs: { bytes: number };
  total_bytes: number;
};

/* ── 更新检查 ───────────────────────────────────────────── */

export type UpdateInfo = {
  current: string;
  latest: string;
  tag?: string;
  has_update: boolean;
  url: string;
  name?: string;
  published_at?: string;
  notes?: string;
};

/* ── 线路（数据源） ─────────────────────────────────────── */

export type LineStatus = "healthy" | "recovering" | "half_open" | "cooling" | "disabled";

export type LineHealth = {
  origin: string;
  kind: "fixed" | "mirror";
  status: LineStatus;
  penalty_level: number;
  consecutive_failures: number;
  ewma_latency_ms: number | null;
  cooldown_until_ms: number | null;
  cooldown_remaining_sec: number;
  total_success: number;
  total_failure: number;
  last_success_at_ms: number | null;
  last_failure_at_ms: number | null;
  last_error_kind: string | null;
};

export type LineItem = { name?: string; url: string; host?: string; health?: LineHealth | null };
export type LineState = {
  base: string;
  default: string;
  fixed: LineItem[];
  mirrors?: LineItem[];
  health?: LineHealth[];
  has_penalized?: boolean;
  offline_guarded?: boolean;
};
export type LineMirrors = { source: string; script?: string; items: LineItem[] };
export type LineProbe = {
  url: string;
  ok: boolean;
  status?: number;
  ms: number;
  error?: string;
  health?: LineHealth | null;
};
export type LineFailoverResult = {
  previous: string;
  next: string;
  session_cleared: boolean;
  fallback_mode: boolean;
  health?: LineHealth | null;
};
export type LineChangedEvent = {
  base: string;
  previous: string;
  reason: string;
  session_cleared: boolean;
};

/** `https://a.b/c` → `a.b`（线路展示用） */
export const hostOf = (url: string) => {
  try { return new URL(url).host; } catch { return url.replace(/^https?:\/\//, "").replace(/\/.*$/, ""); }
};

/* ── 自检：验证 webview → 本地代理 → 上游 的取流链路 ───────── */
export async function selfTest(): Promise<string> {
  const steps: string[] = [];
  try {
    if (!mediaProxyBase) {
      const cfg = await api.mediaProxyConfig().catch(() => null);
      setMediaProxy(cfg);
    }
    const base = getMediaBase();
    const info = await api.play(117, 3);
    steps.push(`play:${info?.video_url ? "ok" : "empty"}`);
    const hlsUrl = `${base}/hls?u=${encodeURIComponent(info.video_url)}`;
    const r1 = await fetch(hlsUrl);
    const txt = await r1.text();
    steps.push(`hls:${r1.status}/${txt.length}/${txt.startsWith("#EXTM3U") ? "m3u8" : "bad"}`);
    const keyLine = txt.split("\n").find((l) => l.startsWith("#EXT-X-KEY"));
    if (keyLine) {
      const m = keyLine.match(/URI="([^"]+)"/);
      if (m) {
        const rustUrl = m[1];
        steps.push(`rustUrl:${redactProxyUrl(rustUrl).slice(0, 60)}`);
        // A/B：用 JS 重新编码同一条上游地址
        const inner = decodeURIComponent(rustUrl.split("?u=")[1] || "");
        steps.push(`inner:${inner.slice(0, 50)}`);
        try {
          const rk = await fetch(rustUrl);
          const bk = await rk.arrayBuffer();
          steps.push(`keyRust:${rk.status}/${bk.byteLength}`);
        } catch (e) { steps.push(`keyRust:throw:${(e as Error).message.slice(0, 30)}`); }
        try {
          const rk2 = await fetch(`${base}/seg?u=${encodeURIComponent(inner)}`);
          const bk2 = await rk2.arrayBuffer();
          steps.push(`keyJs:${rk2.status}/${bk2.byteLength}`);
        } catch (e) { steps.push(`keyJs:throw:${(e as Error).message.slice(0, 30)}`); }
      }
    }
    const segLine = txt.split("\n").find((l) => l && !l.startsWith("#") && isSegmentUrl(l));
    if (segLine) {
      try {
        const r2 = await fetch(segLine.trim());
        const buf = await r2.arrayBuffer();
        steps.push(`seg:${r2.status}/${buf.byteLength}`);
      } catch (e) { steps.push(`seg:throw:${(e as Error).message.slice(0, 40)}`); }
    } else steps.push("seg:no-line");
  } catch (e) {
    steps.push(`err:${(e as Error).message.slice(0, 60)}`);
  }
  return steps.join(" | ");
}

/* ── 格式化 ─────────────────────────────────────────────── */

export const fmt = (n: number | undefined) => {
  const v = Number(n) || 0;
  if (v >= 100_000_000) return `${(v / 100_000_000).toFixed(1).replace(/\.0$/, "")}亿`;
  if (v >= 10_000) return `${(v / 10_000).toFixed(1).replace(/\.0$/, "")}万`;
  return String(v);
};

export const fmtTime = (s: number) => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  return `${m}:${ss.toString().padStart(2, "0")}`;
};

export const dur = (s?: number | string) => {
  const n = Number(s) || 0;
  if (n <= 0) return "";
  const m = Math.floor(n / 60);
  const ss = Math.floor(n % 60);
  return `${m}:${String(ss).padStart(2, "0")}`;
};

/** 非 m3u8 媒体（mp4 等）走 /seg 原样流式透传 */
export function directMedia(url: string): string {
  const norm = normalizeExternalMediaUrl(url);
  if (!norm) return "";
  if (isLocalMedia(norm) || norm.startsWith("blob:")) return norm;
  return mediaProxyBase ? `${mediaProxyBase}/seg?u=${encodeURIComponent(norm)}` : "";
}

/** 按扩展名/常见 HLS 查询特征选择代理方式：m3u8 → 播放列表改写；其它 → 原样透传 */
export function mediaUrl(url: string): string {
  const norm = normalizeExternalMediaUrl(url);
  if (!norm) return "";
  if (isLocalMedia(norm) || norm.startsWith("blob:")) return norm;
  return /\.m3u8(?:$|[?#&])/i.test(norm) ? playlist(norm) : directMedia(norm);
}
