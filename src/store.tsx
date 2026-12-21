import React, { useEffect, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  api,
  getMediaBase,
  hostOf,
  isMediaReady,
  platform as envPlatform,
  setMediaProxy,
  type LineChangedEvent,
  type SourceProfileSpace,
  type SourceProfileState,
  type SpaceChangedEvent,
} from "./api";
import { isStrictSecurity, setStrictSecurity as setHtmlStrictSecurity } from "./html";
import { cancelContentQueries, clearContentCaches, clearLineScopedCaches, setActiveLineKey, setActiveSourceEpoch, setActiveSpaceKey } from "./queries";
import { clearMediaSession } from "./hooks/useMediaSession";
import { playbackProgressStore } from "./playbackStore";
import type { User } from "./types";

export type Platform = "android" | "ios" | "windows" | "macos" | "linux";
export type Theme = "dark" | "light" | "amoled";
export type Tab = "home" | "search" | "category" | "profile";
export type HomeMode = "hall" | "feed";

/** 播放页上下文：ids 是来源列表，index 是当前条目。 */
export type FeedContext = {
  kind: "feed";
  key: string;
  videoIds: number[];
  index: number;
  title: string;
  source: string;
  feedKind?: "video" | "post";
  /** 从观看记录续播：起始集数与秒数 */
  startEp?: number;
  startTime?: number;
};

export type Page =
  | FeedContext
  | { kind: "channel"; key: string; cate: string; name: string }
  | { kind: "ranks"; key: string }
  | { kind: "settings"; key: string }
  | { kind: "posts"; key: string }
  | { kind: "post"; key: string; id: number };

export type PageInput =
  | { kind: "feed"; videoIds: number[]; index: number; title: string; source?: string; feedKind?: "video" | "post"; startEp?: number; startTime?: number }
  | { kind: "channel"; cate: string; name: string }
  | { kind: "ranks" }
  | { kind: "settings" }
  | { kind: "posts" }
  | { kind: "post"; id: number };

export type Toast = { id: number; msg: string; icon?: "ok" | "heart" | "star" | "info" };

/** 观看记录：看到第几集、第几秒（`dur` 用来判断是否已看完） */
export type WatchProgress = { id: number; ep: number; t: number; dur: number; at: number };

/** 按剧记忆的片头/片尾跳过规则 */
export type SkipRule = { head?: number; tail?: number; at: number };

/** 吃瓜正文阅读字号 */
export type ArticleFontSize = 13 | 15 | 17;

export const VALID_PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

type Persist = {
  likes: number[];
  favs: number[];
  history: WatchProgress[];
  follows: number[];
  muted: boolean;
  muteOnStartup: boolean;
  volume: number;
  searchHist: string[];
  homeMode?: HomeMode;
  autoNext?: boolean;
  screenDim?: number;
  playbackRate?: number;
  skipRules?: Record<number, SkipRule>;
  articleFontSize?: ArticleFontSize;
};

// 仅用于读取并迁移旧版本本地收藏、历史和进度；新数据只写入按空间隔离的键。
const LEGACY_LS = "hghub_app_v1";
let activePersistSpaceId = "default";
const spaceStorageKey = (spaceId: string) => `guoplay_space_${spaceId}_state`;
const themeStorageKey = (spaceId: string) => `guoplay_theme_${spaceId}`;
const DEFAULTS: Persist = {
  likes: [], favs: [], history: [], follows: [],
  muted: true, muteOnStartup: true, volume: 0.7, searchHist: [],
  homeMode: "hall",
  autoNext: true,
  screenDim: 0,
  playbackRate: 1,
  skipRules: {},
  articleFontSize: 15,
};

function normalizePlaybackRate(raw: unknown): number {
  const n = Number(raw);
  return (VALID_PLAYBACK_RATES as readonly number[]).includes(n) ? n : 1;
}

function normalizeArticleFontSize(raw: unknown): ArticleFontSize {
  return raw === 13 || raw === 17 ? raw : 15;
}

function pruneSkipRules(rules: Record<number, SkipRule>, max = 100): Record<number, SkipRule> {
  const entries = Object.entries(rules);
  if (entries.length <= max) return rules;
  entries.sort((a, b) => b[1].at - a[1].at);
  const out: Record<number, SkipRule> = {};
  for (const [k, v] of entries.slice(0, max)) {
    out[Number(k)] = v;
  }
  return out;
}

function normalizeSkipRules(raw: unknown): Record<number, SkipRule> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<number, SkipRule> = {};
  for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
    const id = Number(k);
    if (!Number.isFinite(id) || id <= 0 || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const r = val as Partial<SkipRule>;
    const head = typeof r.head === "number" && Number.isFinite(r.head) && r.head > 0 ? Math.round(r.head) : undefined;
    const tail = typeof r.tail === "number" && Number.isFinite(r.tail) && r.tail > 0 ? Math.round(r.tail) : undefined;
    if (head === undefined && tail === undefined) continue;
    const at = typeof r.at === "number" && Number.isFinite(r.at) ? r.at : Date.now();
    out[id] = { ...(head !== undefined ? { head } : {}), ...(tail !== undefined ? { tail } : {}), at };
  }
  return pruneSkipRules(out, 100);
}

function normalizeNumArray(raw: unknown, max = 2000): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item === "number" && Number.isFinite(item) && item > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
      if (out.length >= max) break;
    }
  }
  return out;
}

function normalizeStrArray(raw: unknown, max = 80): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/** 旧版本 history 是 number[]，读出来时升级成带进度的结构并按时间去重截断 */
function normalizeHistory(raw: unknown): WatchProgress[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<number, WatchProgress>();
  raw.forEach((item, i) => {
    let entry: WatchProgress | null = null;
    if (typeof item === "number") {
      if (Number.isFinite(item) && item > 0) {
        entry = { id: item, ep: 1, t: 0, dur: 0, at: Date.now() - i };
      }
    } else {
      const h = item as Partial<WatchProgress> | null;
      if (h && typeof h.id === "number" && Number.isFinite(h.id) && h.id > 0) {
        const ep = typeof h.ep === "number" && Number.isFinite(h.ep) && h.ep >= 1 ? Math.floor(h.ep) : 1;
        const t = typeof h.t === "number" && Number.isFinite(h.t) && h.t >= 0 ? h.t : 0;
        const dur = typeof h.dur === "number" && Number.isFinite(h.dur) && h.dur >= 0 ? h.dur : 0;
        const at = typeof h.at === "number" && Number.isFinite(h.at) && h.at > 0 ? h.at : Date.now() - i;
        entry = { id: h.id, ep, t, dur, at };
      }
    }
    if (!entry) return;
    const prev = byId.get(entry.id);
    if (!prev || entry.at > prev.at) byId.set(entry.id, entry);
  });
  return Array.from(byId.values())
    .sort((a, b) => b.at - a.at)
    .slice(0, 80);
}

export function resolveInitialMuted(p: Pick<Persist, "muteOnStartup" | "muted">): boolean {
  return p.muteOnStartup ? true : p.muted;
}

export function loadPersist(spaceId = activePersistSpaceId): Persist {
  try {
    const key = spaceStorageKey(spaceId);
    let raw = localStorage.getItem(key);
    if (!raw && spaceId === "default") raw = localStorage.getItem(LEGACY_LS);
    if (!raw) return { ...DEFAULTS };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULTS };
    const p = { ...DEFAULTS, ...(parsed as Partial<Persist>) };
    const muteOnStartup = p.muteOnStartup !== false;
    const autoNext = p.autoNext !== false;
    const screenDim = typeof p.screenDim === "number" && Number.isFinite(p.screenDim) ? Math.max(0, Math.min(0.75, p.screenDim)) : 0;
    const volume = typeof p.volume === "number" && Number.isFinite(p.volume) ? Math.max(0, Math.min(1, p.volume)) : DEFAULTS.volume;
    const homeMode = (p.homeMode === "feed" ? "feed" : "hall") as HomeMode;
    const playbackRate = normalizePlaybackRate(p.playbackRate);
    const skipRules = normalizeSkipRules(p.skipRules);
    const articleFontSize = normalizeArticleFontSize(p.articleFontSize);
    return {
      likes: normalizeNumArray(p.likes),
      favs: normalizeNumArray(p.favs),
      follows: normalizeNumArray(p.follows),
      searchHist: normalizeStrArray(p.searchHist),
      muteOnStartup,
      autoNext,
      screenDim,
      volume,
      muted: p.muted === true,
      history: normalizeHistory(p.history),
      homeMode,
      playbackRate,
      skipRules,
      articleFontSize,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

let persistMirror: { spaceId: string; value: Persist; stored: boolean } | null = null;

function savePersist(p: Partial<Persist>, spaceId = activePersistSpaceId) {
  try {
    const key = spaceStorageKey(spaceId);
    const hasStored = localStorage.getItem(key) !== null;
    const mirrored = persistMirror?.spaceId === spaceId ? persistMirror : null;
    const current = hasStored
      ? (mirrored?.value ?? loadPersist(spaceId))
      : mirrored && !mirrored.stored
        ? mirrored.value
        : (spaceId === "default" ? { ...DEFAULTS, ...loadPersist(spaceId) } : { ...DEFAULTS });
    const next: Persist = { ...current, ...p };
    let stored = false;
    try {
      localStorage.setItem(key, JSON.stringify(next));
      stored = true;
      // 成功迁移并写入新键后清理旧版品牌键，避免遗留旧数据。
      if (spaceId === "default") {
        try { localStorage.removeItem(LEGACY_LS); } catch { /* ignore */ }
      }
    } catch {
      /* ignore */
    }
    persistMirror = { spaceId, value: next, stored };
  } catch {
    /* ignore */
  }
}

function persistSnapshot(state: Store, spaceId = state.activeSpaceId): void {
  savePersist({
    likes: state.likes,
    favs: state.favs,
    history: state.history,
    follows: state.follows,
    muted: state.muted,
    muteOnStartup: state.muteOnStartup,
    volume: state.volume,
    searchHist: state.searchHist,
    homeMode: state.homeMode,
    autoNext: state.autoNext,
    screenDim: state.screenDim,
    playbackRate: state.playbackRate,
    skipRules: state.skipRules,
    articleFontSize: state.articleFontSize,
  }, spaceId);
}

function readSavedTheme(spaceId = activePersistSpaceId): Theme | null {
  try {
    const raw = localStorage.getItem(themeStorageKey(spaceId));
    return raw === "dark" || raw === "light" || raw === "amoled" ? raw : null;
  } catch {
    return null;
  }
}

function readTheme(spaceId = activePersistSpaceId): Theme {
  return readSavedTheme(spaceId) ?? "dark";
}

function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle("theme-light", theme === "light");
  document.documentElement.classList.toggle("theme-amoled", theme === "amoled");
  document.documentElement.classList.add(`plat-${envPlatform}`);
  document.documentElement.style.colorScheme = theme === "light" ? "light" : "dark";
}

type SourceProfileSyncOptions = {
  force?: boolean;
  uiMode?: HomeMode;
  theme?: Theme;
  providerType?: SourceProfileSpace["providerType"] | "";
  lineBase?: string;
  bumpEpoch?: boolean;
};

export type Store = {
  platform: Platform;
  theme: Theme; setTheme: (t: Theme) => void;
  sourceProfile: SourceProfileState | null;
  sourceProfileReady: boolean;
  sourceEpoch: number;
  activeSpaceId: string;
  sourceConfigured: boolean;
  restPoolAvailable: boolean;
  applySourceProfile: (profile: SourceProfileState, options?: SourceProfileSyncOptions) => void;
  importSourceProfile: (text: string) => Promise<SourceProfileState>;
  switchSpace: (spaceId: string, pin?: string) => Promise<void>;
  setSpacePin: (spaceId: string, pin: string, currentPin?: string) => Promise<void>;
  tab: Tab; setTab: (t: Tab) => void;
  stack: Page[]; push: (p: PageInput) => void; pop: () => void;
  user: User | null; setUser: (u: User | null) => void;
  loginOpen: boolean; setLoginOpen: (b: boolean) => void;
  logout: () => Promise<void>;
  likes: number[]; favs: number[]; history: WatchProgress[]; follows: number[];
  isLiked: (id: number) => boolean; isFav: (id: number) => boolean;
  getProgress: (id: number) => WatchProgress | undefined;
  toggleLikeLocal: (id: number) => boolean;
  toggleFavLocal: (id: number) => boolean;
  removeFav: (id: number) => void;
  /** 记一条观看记录；`ep/t/dur` 省略时保留原进度，`ep` 变了就把进度归零 */
  addHistory: (id: number, ep?: number, t?: number, dur?: number) => void;
  removeHistory: (id: number) => void;
  clearHistory: () => void;
  toggleFollowLocal: (uid: number) => boolean;
  theater: boolean; setTheater: (v: boolean | ((p: boolean) => boolean)) => void;
  fs: boolean; setFs: (v: boolean | ((p: boolean) => boolean)) => void;
  /** 清屏模式（单击屏幕消除所有控件，只保留纯视频内容） */
  clean: boolean; setClean: (v: boolean | ((p: boolean) => boolean)) => void;
  /** 锁屏防误触模式（隐藏播放与悬浮导航控件，仅保留解锁按钮） */
  controlsLocked: boolean; setControlsLocked: (v: boolean | ((p: boolean) => boolean)) => void;
  muted: boolean; setMuted: (v: boolean | ((p: boolean) => boolean)) => void;
  muteOnStartup: boolean; setMuteOnStartup: (on: boolean) => void;
  homeMode: HomeMode; setHomeMode: (mode: HomeMode) => void;
  autoNext: boolean; setAutoNext: (v: boolean) => void;
  screenDim: number; setScreenDim: (v: number) => void;
  playbackRate: number; setPlaybackRate: (r: number) => void;
  skipRules: Record<number, SkipRule>;
  setSkipRule: (id: number, patch: { head?: number; tail?: number }) => void;
  clearSkipRule: (id: number) => void;
  articleFontSize: ArticleFontSize; setArticleFontSize: (s: ArticleFontSize) => void;
  sleepTimerMinutes: number | null;
  sleepTimerDeadline: number | null;
  setSleepTimer: (m: number | null) => void;
  exportUserData: () => string;
  importUserData: (raw: string | Record<string, unknown>) => { ok: boolean; count: number; error?: string };
  volume: number; setVolume: (v: number) => void;
  searchHist: string[]; addSearch: (q: string) => void; clearSearchHist: () => void;
  strictSecurity: boolean; strictSecurityReady: boolean; securityPending: boolean; cliRelaxed: boolean; setStrictSecurity: (on: boolean) => Promise<void>;
  lineBase: string;
  syncActiveLine: (base: string, opts?: { sessionCleared?: boolean; clearCaches?: boolean }) => void;
  mediaBase: string; mediaReady: boolean;
  toasts: Toast[]; toast: (msg: string, icon?: Toast["icon"]) => void;
};

import type { StoreApi } from "zustand";

type StoreHook = {
  <U>(selector: (state: Store) => U): U;
  getState: () => Store;
  setState: StoreApi<Store>["setState"];
  subscribe: StoreApi<Store>["subscribe"];
  getInitialState: () => Store;
};

export function useStoreFields<K extends keyof Store>(...keys: K[]): Pick<Store, K> {
  return useStore(useShallow((state) => Object.fromEntries(keys.map((key) => [key, state[key]])) as Pick<Store, K>));
}

let seq = 0;
let toastSeq = 0;
let profileRequestSeq = 0;
let profileTransitionSeq = 0;
const initialPersist = loadPersist();

async function applyProfileTransition(
  get: () => Store,
  profile: SourceProfileState,
): Promise<SourceProfileSpace | undefined> {
  const expectedReqSeq = profileRequestSeq;
  const expectedTransSeq = profileTransitionSeq;
  cancelContentQueries();
  const activeSpace = profile.spaces.find((space) => space.id === profile.activeSpaceId);
  const line = await api.lineState().catch(() => null);
  if (expectedReqSeq !== profileRequestSeq || expectedTransSeq !== profileTransitionSeq) {
    return activeSpace;
  }
  const resolvedLineBase = line?.base || activeSpace?.baseUrl || "";
  get().applySourceProfile(profile, { force: true, lineBase: resolvedLineBase, bumpEpoch: true });
  return activeSpace;
}

export const useStore: StoreHook = create<Store>((set, get) => ({
  platform: envPlatform,
  theme: readTheme(),
  setTheme: (theme: Theme) => {
    applyTheme(theme);
    try { localStorage.setItem(themeStorageKey(get().activeSpaceId), theme); } catch { /* ignore */ }
    set({ theme });
  },
  sourceProfile: null,
  sourceProfileReady: false,
  sourceEpoch: 0,
  activeSpaceId: "default",
  sourceConfigured: false,
  restPoolAvailable: false,
  applySourceProfile: (profile, options) => {
    const previous = get();
    const nextId = profile.activeSpaceId || "default";
    const changedSpace = previous.activeSpaceId !== nextId;
    const resetRuntime = changedSpace || !!options?.force;
    if (changedSpace && previous.sourceProfileReady) persistSnapshot(previous, previous.activeSpaceId);
    activePersistSpaceId = nextId;
    const nextEpoch = (options?.bumpEpoch ?? resetRuntime) ? previous.sourceEpoch + 1 : previous.sourceEpoch;
    setActiveSpaceKey(nextId);
    setActiveSourceEpoch(nextEpoch);
    const space = profile.spaces.find((item) => item.id === nextId);
    const nextLineBase = options?.lineBase !== undefined
      ? options.lineBase
      : changedSpace
        ? (space?.baseUrl || "")
        : previous.lineBase;
    setActiveLineKey(nextLineBase);
    const persisted = loadPersist(nextId);
    const savedTheme = readSavedTheme(nextId);
    const theme = savedTheme ?? options?.theme ?? space?.theme ?? "dark";
    const homeMode = options?.uiMode ?? space?.uiMode ?? persisted.homeMode ?? "hall";
    const providerType = options?.providerType ?? space?.providerType ?? "";
    if (resetRuntime) {
      persistMirror = null;
      profileTransitionSeq += 1;
      void clearContentCaches();
      clearMediaSession();
      playbackProgressStore.reset();
    }
    const nextTheme = resetRuntime ? theme : (!savedTheme && space?.theme ? space.theme : previous.theme);
    const nextHomeMode = resetRuntime ? homeMode : (previous.sourceProfileReady ? previous.homeMode : homeMode);
    applyTheme(nextTheme);
    set({
      ...(resetRuntime ? persisted : {}),
      ...(resetRuntime ? { muted: resolveInitialMuted(persisted) } : {}),
      theme: nextTheme,
      homeMode: nextHomeMode,
      lineBase: nextLineBase,
      sourceEpoch: nextEpoch,
      sourceProfile: profile,
      sourceProfileReady: true,
      activeSpaceId: nextId,
      sourceConfigured: profile.configured,
      restPoolAvailable: profile.configured && providerType === "rest-pool",
      user: resetRuntime ? null : previous.user,
      ...(resetRuntime
        ? {
            tab: "home" as Tab,
            stack: [],
            loginOpen: false,
            theater: false,
            fs: false,
            clean: false,
            controlsLocked: false,
            sleepTimerMinutes: null,
            sleepTimerDeadline: null,
          }
        : {}),
    });
    if (resetRuntime && profile.configured && providerType === "rest-pool") {
      void api.me().then((user) => {
        const cur = get();
        if (cur.activeSpaceId === nextId && cur.sourceEpoch === nextEpoch) set({ user });
      }).catch(() => {
        const cur = get();
        if (cur.activeSpaceId === nextId && cur.sourceEpoch === nextEpoch) set({ user: null });
      });
    }
  },
  importSourceProfile: async (text) => {
    const reqSeq = ++profileRequestSeq;
    inFlightSpaceTransition += 1;
    try {
      const profile = await api.sourceProfileImport(text);
      if (reqSeq !== profileRequestSeq) return profile;
      await applyProfileTransition(get, profile);
      return profile;
    } finally {
      inFlightSpaceTransition = Math.max(0, inFlightSpaceTransition - 1);
    }
  },
  switchSpace: async (spaceId, pin) => {
    const reqSeq = ++profileRequestSeq;
    inFlightSpaceTransition += 1;
    try {
      const profile = await api.spaceSwitch(spaceId, pin);
      if (reqSeq !== profileRequestSeq) return;
      const activeSpace = await applyProfileTransition(get, profile);
      get().toast(`已切换至${activeSpace?.name || "目标空间"}`, "ok");
    } finally {
      inFlightSpaceTransition = Math.max(0, inFlightSpaceTransition - 1);
    }
  },
  setSpacePin: async (spaceId, pin, currentPin) => {
    const profile = await api.spaceSetPin(spaceId, pin, currentPin);
    get().applySourceProfile(profile);
    get().toast(currentPin ? "空间 PIN 已更新" : "空间 PIN 已设置", "ok");
  },
  tab: "home",
  setTab: (tab: Tab) => set({ tab, stack: [], clean: false, controlsLocked: false }),
  stack: [],
  push: (pg: PageInput) => set((s) => ({
    clean: false,
    controlsLocked: false,
    stack: [...s.stack, { ...pg, key: `p${++seq}` } as Page],
  })),
  pop: () => set((s) => ({
    clean: false,
    controlsLocked: false,
    stack: s.stack.slice(0, -1),
  })),
  user: null,
  setUser: (user: User | null) => set({ user }),
  loginOpen: false,
  setLoginOpen: (loginOpen: boolean) => set({ loginOpen }),
  logout: async () => {
    try { await api.logout(); } catch { /* ignore */ }
    get().setUser(null);
    get().toast("已退出登录", "info");
  },
  likes: initialPersist.likes,
  favs: initialPersist.favs,
  history: initialPersist.history,
  follows: initialPersist.follows,
  isLiked: (id: number) => get().likes.includes(id),
  isFav: (id: number) => get().favs.includes(id),
  getProgress: (id: number) => get().history.find((h) => h.id === id),
  toggleLikeLocal: (id: number) => {
    let on = false;
    set((s) => {
      on = !s.likes.includes(id);
      const likes = on ? [id, ...s.likes] : s.likes.filter((x) => x !== id);
      savePersist({ likes });
      return { likes };
    });
    return on;
  },
  toggleFavLocal: (id: number) => {
    let on = false;
    set((s) => {
      on = !s.favs.includes(id);
      const favs = on ? [id, ...s.favs] : s.favs.filter((x) => x !== id);
      savePersist({ favs });
      return { favs };
    });
    return on;
  },
  removeFav: (id: number) => {
    set((s) => {
      const favs = s.favs.filter((x) => x !== id);
      savePersist({ favs });
      return { favs };
    });
  },
  toggleFollowLocal: (uid: number) => {
    let on = false;
    set((s) => {
      on = !s.follows.includes(uid);
      const follows = on ? [uid, ...s.follows] : s.follows.filter((x) => x !== uid);
      savePersist({ follows });
      return { follows };
    });
    return on;
  },
  addHistory: (id: number, ep?: number, t?: number, dur?: number) => {
    if (!id) return;
    set((s) => {
      const prev = s.history.find((x) => x.id === id);
      const epChanged = ep !== undefined && prev !== undefined && prev.ep !== ep;
      const entry: WatchProgress = {
        id,
        ep: ep ?? prev?.ep ?? 1,
        t: epChanged ? 0 : (t ?? prev?.t ?? 0),
        dur: epChanged ? (dur ?? 0) : (dur ?? prev?.dur ?? 0),
        at: Date.now(),
      };
      const history = [entry, ...s.history.filter((x) => x.id !== id)].slice(0, 80);
      savePersist({ history });
      return { history };
    });
  },
  removeHistory: (id: number) => {
    set((s) => {
      const history = s.history.filter((x) => x.id !== id);
      savePersist({ history });
      return { history };
    });
  },
  clearHistory: () => {
    savePersist({ history: [] });
    set({ history: [] });
  },
  theater: false,
  setTheater: (v) => set((s) => ({ theater: typeof v === "function" ? v(s.theater) : v })),
  fs: false,
  setFs: (v) => set((s) => {
    const next = typeof v === "function" ? v(s.fs) : v;
    if (!next) {
      invoke("set_orientation", { landscape: false }).catch(() => {});
      try { screen.orientation?.unlock?.(); } catch { /* ignore */ }
    }
    return { fs: next };
  }),
  clean: false,
  setClean: (v) => set((s) => ({ clean: typeof v === "function" ? v(s.clean) : v })),
  controlsLocked: false,
  setControlsLocked: (v) => set((s) => ({ controlsLocked: typeof v === "function" ? v(s.controlsLocked) : v })),
  muted: resolveInitialMuted(initialPersist),
  setMuted: (v) => set((s) => {
    const muted = typeof v === "function" ? v(s.muted) : v;
    if (!muted && s.volume <= 0) {
      const volume = 0.7;
      savePersist({ muted, volume });
      return { muted, volume };
    }
    savePersist({ muted });
    return { muted };
  }),
  muteOnStartup: initialPersist.muteOnStartup,
  setMuteOnStartup: (muteOnStartup) => {
    savePersist({ muteOnStartup });
    set({ muteOnStartup });
  },
  homeMode: initialPersist.homeMode || "hall",
  setHomeMode: (homeMode: HomeMode) => {
    savePersist({ homeMode });
    set({ homeMode });
  },
  autoNext: initialPersist.autoNext !== false,
  setAutoNext: (autoNext: boolean) => {
    savePersist({ autoNext });
    set({ autoNext });
  },
  screenDim: initialPersist.screenDim || 0,
  setScreenDim: (screenDim: number) => {
    const v = Math.max(0, Math.min(0.75, screenDim));
    savePersist({ screenDim: v });
    set({ screenDim: v });
  },
  playbackRate: initialPersist.playbackRate ?? 1,
  setPlaybackRate: (r: number) => {
    const playbackRate = normalizePlaybackRate(r);
    savePersist({ playbackRate });
    set({ playbackRate });
  },
  skipRules: initialPersist.skipRules ?? {},
  setSkipRule: (id: number, patch: { head?: number; tail?: number }) => {
    if (!Number.isFinite(id) || id <= 0) return;
    set((s) => {
      const prev = s.skipRules[id] || { at: Date.now() };
      const nextRule: SkipRule = { ...prev, at: Date.now() };
      if ("head" in patch) {
        if (typeof patch.head === "number" && Number.isFinite(patch.head) && patch.head > 0) {
          nextRule.head = Math.round(patch.head);
        } else {
          delete nextRule.head;
        }
      }
      if ("tail" in patch) {
        if (typeof patch.tail === "number" && Number.isFinite(patch.tail) && patch.tail > 0) {
          nextRule.tail = Math.round(patch.tail);
        } else {
          delete nextRule.tail;
        }
      }
      const nextMap = { ...s.skipRules };
      if (nextRule.head === undefined && nextRule.tail === undefined) {
        delete nextMap[id];
      } else {
        nextMap[id] = nextRule;
      }
      const skipRules = pruneSkipRules(nextMap, 100);
      savePersist({ skipRules });
      return { skipRules };
    });
  },
  clearSkipRule: (id: number) => {
    set((s) => {
      if (!(id in s.skipRules)) return {};
      const skipRules = { ...s.skipRules };
      delete skipRules[id];
      savePersist({ skipRules });
      return { skipRules };
    });
  },
  articleFontSize: initialPersist.articleFontSize ?? 15,
  setArticleFontSize: (size: ArticleFontSize) => {
    const articleFontSize = normalizeArticleFontSize(size);
    savePersist({ articleFontSize });
    set({ articleFontSize });
  },
  sleepTimerMinutes: null,
  sleepTimerDeadline: null,
  setSleepTimer: (m: number | null) => {
    if (m === null) {
      set({ sleepTimerMinutes: null, sleepTimerDeadline: null });
    } else if (m === -1) {
      set({ sleepTimerMinutes: -1, sleepTimerDeadline: null });
    } else {
      set({ sleepTimerMinutes: m, sleepTimerDeadline: Date.now() + m * 60 * 1000 });
    }
  },
  exportUserData: () => {
    const s = get();
    const backup = {
      version: 1,
      appName: "GuoPlay",
      spaceId: s.activeSpaceId,
      createdAt: new Date().toISOString(),
      favs: s.favs,
      history: s.history,
      follows: s.follows,
      searchHist: s.searchHist,
      skipRules: s.skipRules,
    };
    return JSON.stringify(backup, null, 2);
  },
  importUserData: (raw: string | Record<string, unknown>) => {
    try {
      const data = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, count: 0 };
      const obj = data as Record<string, unknown>;
      const s = get();

      const backupSpaceId = typeof obj.spaceId === "string" ? obj.spaceId.trim() : "";
      if (backupSpaceId && backupSpaceId !== s.activeSpaceId) {
        return {
          ok: false,
          count: 0,
          error: `该备份属于空间「${backupSpaceId}」，无法直接导入当前空间「${s.activeSpaceId}」`,
        };
      }

      const existingFavSet = new Set(s.favs);
      const rawFavs = Array.isArray(obj.favs)
        ? obj.favs.filter((x): x is number => typeof x === "number" && Number.isFinite(x) && x > 0)
        : [];
      const addedFavs = Array.from(new Set(rawFavs)).filter((id) => !existingFavSet.has(id));
      const newFavs = [...addedFavs, ...s.favs].slice(0, 2000);
      const addedFavCount = newFavs.filter((id) => !existingFavSet.has(id)).length;

      const existingFollowSet = new Set(s.follows);
      const rawFollows = Array.isArray(obj.follows)
        ? obj.follows.filter((x): x is number => typeof x === "number" && Number.isFinite(x) && x > 0)
        : [];
      const addedFollows = Array.from(new Set(rawFollows)).filter((uid) => !existingFollowSet.has(uid));
      const newFollows = [...addedFollows, ...s.follows].slice(0, 2000);
      const addedFollowCount = newFollows.filter((uid) => !existingFollowSet.has(uid)).length;

      const existingSearchSet = new Set(s.searchHist);
      const rawSearch = Array.isArray(obj.searchHist)
        ? obj.searchHist.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean)
        : [];
      const addedSearchCandidates = Array.from(new Set(rawSearch)).filter((q) => !existingSearchSet.has(q));
      const newSearchHist = [...addedSearchCandidates, ...s.searchHist].slice(0, 12);
      const addedSearchCount = newSearchHist.filter((q) => !existingSearchSet.has(q)).length;

      const existingHistoryMap = new Map(s.history.map((h) => [h.id, h]));
      const dedupedIncoming = new Map<number, WatchProgress>();
      for (const h of normalizeHistory(obj.history)) {
        const prevIn = dedupedIncoming.get(h.id);
        if (!prevIn || h.at > prevIn.at) dedupedIncoming.set(h.id, h);
      }
      const changedHistoryIds = new Set<number>();
      dedupedIncoming.forEach((h) => {
        const cur = existingHistoryMap.get(h.id);
        if (!cur || h.at > cur.at) {
          existingHistoryMap.set(h.id, h);
          changedHistoryIds.add(h.id);
        }
      });
      const newHistory = Array.from(existingHistoryMap.values())
        .sort((a, b) => b.at - a.at)
        .slice(0, 80);
      const changedHistoryCount = newHistory.filter((h) => changedHistoryIds.has(h.id)).length;

      const incomingSkipRules = normalizeSkipRules(obj.skipRules);
      const mergedSkipRules: Record<number, SkipRule> = { ...s.skipRules };
      const changedSkipIds = new Set<number>();
      for (const [k, rule] of Object.entries(incomingSkipRules)) {
        const id = Number(k);
        const cur = mergedSkipRules[id];
        if (!cur || rule.at > cur.at) {
          mergedSkipRules[id] = rule;
          changedSkipIds.add(id);
        }
      }
      const newSkipRules = pruneSkipRules(mergedSkipRules, 100);
      const changedSkipCount = Object.keys(newSkipRules).filter((k) => changedSkipIds.has(Number(k))).length;

      const count = addedFavCount + addedFollowCount + addedSearchCount + changedHistoryCount + changedSkipCount;
      if (count > 0) {
        savePersist({
          favs: newFavs,
          history: newHistory,
          follows: newFollows,
          searchHist: newSearchHist,
          skipRules: newSkipRules,
        });
        set({
          favs: newFavs,
          history: newHistory,
          follows: newFollows,
          searchHist: newSearchHist,
          skipRules: newSkipRules,
        });
      }
      return { ok: true, count };
    } catch {
      return { ok: false, count: 0 };
    }
  },
  volume: initialPersist.volume,
  setVolume: (v) => {
    const volume = Math.max(0, Math.min(1, v));
    const muted = volume === 0;
    savePersist({ volume, muted });
    set({ volume, muted });
  },
  searchHist: initialPersist.searchHist,
  addSearch: (q) => {
    const t = q.trim();
    if (!t) return;
    set((s) => {
      const searchHist = [t, ...s.searchHist.filter((x) => x !== t)].slice(0, 12);
      savePersist({ searchHist });
      return { searchHist };
    });
  },
  clearSearchHist: () => {
    savePersist({ searchHist: [] });
    set({ searchHist: [] });
  },
  strictSecurity: isStrictSecurity(),
  strictSecurityReady: false,
  securityPending: false,
  cliRelaxed: false,
  lineBase: "",
  syncActiveLine: (base: string, opts?: { sessionCleared?: boolean; clearCaches?: boolean }) => {
    const prev = get().lineBase;
    const changed = prev !== base;
    const nextEpoch = changed ? get().sourceEpoch + 1 : get().sourceEpoch;
    if (changed) setActiveSourceEpoch(nextEpoch);
    setActiveLineKey(base);
    if (opts?.clearCaches ?? changed) {
      clearLineScopedCaches();
    }
    set((s) => ({
      lineBase: base,
      sourceEpoch: nextEpoch,
      user: opts?.sessionCleared ? null : s.user,
    }));
  },
  mediaBase: getMediaBase(),
  mediaReady: isMediaReady(),
  setStrictSecurity: async (on: boolean) => {
    if (!get().strictSecurityReady) throw new Error("安全设置尚未读取，请重新启动应用");
    set({ securityPending: true });
    try {
      const saved = await api.securitySet(on);
      setHtmlStrictSecurity(saved);
      set({ strictSecurity: saved });
    } finally {
      set({ securityPending: false });
    }
  },
  toasts: [],
  toast: (msg: string, icon?: Toast["icon"]) => {
    const id = ++toastSeq;
    set((s) => ({ toasts: [...s.toasts.slice(-2), { id, msg, icon }] }));
    window.setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));
    }, 2200);
  },
})) as unknown as StoreHook;

/** 处理后端广播的 `line:changed` 事件，统一同步线路、缓存与登录态 */
export function applyLineChangedEvent(payload: LineChangedEvent | null | undefined): void {
  if (!payload?.base || inFlightSpaceTransition > 0) return;
  const store = useStore.getState();
  const changed = store.lineBase !== payload.base;
  store.syncActiveLine(payload.base, {
    sessionCleared: !!payload.session_cleared,
    clearCaches: changed,
  });
  if (changed && payload.reason === "auto_failover") {
    store.toast(`主线路异常，已自动切换至 ${hostOf(payload.base)}`, "info");
  }
}

let inFlightSpaceTransition = 0;

export function applySpaceChangedEvent(payload: SpaceChangedEvent | null | undefined): void {
  if (!payload?.spaceId || inFlightSpaceTransition > 0) return;
  const store = useStore.getState();
  if (store.activeSpaceId === payload.spaceId && store.lineBase === (payload.base || "")) return;
  const current = store.sourceProfile;
  const profile: SourceProfileState = current?.configured
    ? { ...current, activeSpaceId: payload.spaceId }
    : {
      configured: !!payload.providerType,
      activeSpaceId: payload.spaceId,
      spaces: payload.providerType ? [{
        id: payload.spaceId,
        name: payload.spaceId === "default" ? "默认片库" : "隐私空间",
        uiMode: payload.uiMode,
        theme: payload.theme,
        locked: false,
        pinSet: false,
        providerType: payload.providerType,
        baseUrl: payload.base,
        lineCount: payload.base ? 1 : 0,
      }] : [],
    };
  store.applySourceProfile(profile, {
    force: true,
    uiMode: payload.uiMode,
    theme: payload.theme,
    providerType: payload.providerType,
    lineBase: payload.base || "",
    bumpEpoch: true,
  });
}

export function AppProvider({ children, gate = false }: { children: React.ReactNode; gate?: boolean }) {
  const [bootReady, setBootReady] = useState(() => !gate || isMediaReady());

  useEffect(() => {
    applyTheme(useStore.getState().theme);
    let settled = false;
    let disposed = false;
    let fallbackApplied = false;
    let unlistenLine: (() => void) | null = null;
    let unlistenSpace: (() => void) | null = null;
    const finishBoot = (fallback = false) => {
      if (settled) return;
      settled = true;
      if (fallback) fallbackApplied = true;
      if (fallback && !isMediaReady()) {
        setMediaProxy(null);
        useStore.setState({ mediaBase: getMediaBase(), mediaReady: true });
      }
      if (fallback && !useStore.getState().sourceProfileReady) {
        useStore.getState().applySourceProfile({ configured: false, activeSpaceId: "default", spaces: [] });
      }
      setBootReady(true);
    };
    const fallbackTimer = gate ? window.setTimeout(() => finishBoot(true), 1500) : undefined;

    const hasTauriEvent =
      typeof window !== "undefined" &&
      Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
    if (hasTauriEvent) {
      listen<LineChangedEvent>("line:changed", (ev) => {
        applyLineChangedEvent(ev?.payload);
      })
        .then((fn) => {
          if (disposed) fn();
          else unlistenLine = fn;
        })
        .catch(() => { /* 非 Tauri 运行时忽略 */ });
      listen<SpaceChangedEvent>("space:changed", (ev) => {
        applySpaceChangedEvent(ev?.payload);
      })
        .then((fn) => {
          if (disposed) fn();
          else unlistenSpace = fn;
        })
        .catch(() => { /* 非 Tauri 运行时忽略 */ });
    }

    api.boot()
      .then((r) => {
        if (disposed) return;
        setMediaProxy(r?.media_proxy);
        const store = useStore.getState();
        const bootBase = r.base || "";
        const userMovedAway = fallbackApplied && (
          store.sourceConfigured ||
          store.activeSpaceId !== "default" ||
          store.stack.length > 0 ||
          store.tab !== "home"
        );
        if (!userMovedAway) {
          const syncOpts = { lineBase: bootBase, force: fallbackApplied, bumpEpoch: fallbackApplied };
          if (r.source_profile) store.applySourceProfile(r.source_profile, syncOpts);
          else store.applySourceProfile({ configured: false, activeSpaceId: "default", spaces: [] }, syncOpts);
          if (r.user && (r.user as User).id) store.setUser(r.user as User);
        }
        if (typeof r.strict_security === "boolean") {
          setHtmlStrictSecurity(r.strict_security);
          useStore.setState({
            strictSecurity: r.strict_security,
            strictSecurityReady: true,
          });
        }
        useStore.setState({
          cliRelaxed: !!r.cli_relaxed,
          mediaBase: getMediaBase(),
          mediaReady: true,
        });
        finishBoot(false);
      })
      .catch(() => {
        if (disposed) return;
        /* 离线或纯浏览器测试环境兜底 */
        finishBoot(true);
      });

    return () => {
      disposed = true;
      if (unlistenLine) unlistenLine();
      if (unlistenSpace) unlistenSpace();
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
    };
  }, [gate]);

  if (gate && !bootReady) {
    return <div className="absolute inset-0 bg-canvas" />;
  }
  return <>{children}</>;
}
