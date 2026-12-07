import { useSyncExternalStore } from "react";
import { isLocalMedia, mediaUrl } from "../api";

export type Media3Bridge = {
  isAvailable: () => boolean;
  load: (src: string, autoPlay: boolean, muted: boolean, volume: number, rate: number) => void;
  play: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
  setRate: (rate: number) => void;
  setMuted: (muted: boolean) => void;
  setVolume: (volume: number) => void;
  setFit: (fit: "contain" | "cover") => void;
  setBounds: (left: number, top: number, width: number, height: number, visible: boolean) => void;
  enterPip: () => boolean;
  release: () => void;
};

export type Media3EventMap = {
  ready: Record<string, never>;
  time: { currentTime: number; duration: number; buffered?: number };
  size: { width: number; height: number };
  playing: Record<string, never>;
  paused: Record<string, never>;
  waiting: Record<string, never>;
  ended: Record<string, never>;
  error: { message?: string };
  pip: { active: boolean };
};

export type Media3EventType = keyof Media3EventMap;
export type Media3EventListener = <K extends Media3EventType>(type: K, payload: Media3EventMap[K]) => void;

type Media3Window = Window & {
  __GUOPLAY_MEDIA3__?: Media3Bridge;
  __guoplayMedia3Event?: (type: string, payloadJson?: string | Record<string, unknown>) => void;
};

const eventListeners = new Set<Media3EventListener>();
const pipListeners = new Set<() => void>();

let dispatcherInstalled = false;
let activeOwnerId = 0;
let pipActiveState = false;
let lastBoundsKey = "";

function getMedia3Window(): Media3Window | null {
  return typeof window !== "undefined" ? (window as Media3Window) : null;
}

export function getMedia3Bridge(): Media3Bridge | null {
  const bridge = getMedia3Window()?.__GUOPLAY_MEDIA3__;
  if (!bridge) return null;
  try {
    return bridge.isAvailable?.() ? bridge : null;
  } catch {
    return null;
  }
}

export function isMedia3Available(): boolean {
  return getMedia3Bridge() !== null;
}

function syncRootClasses(active: boolean, pip: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.toggle("is-media3-active", active);
  root.classList.toggle("is-media3-pip", active && pip);
}

function setPipActive(next: boolean): void {
  if (pipActiveState === next) return;
  pipActiveState = next;
  syncRootClasses(activeOwnerId > 0, next);
  for (const fn of pipListeners) {
    fn();
  }
}

function parsePayload(raw?: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" ? raw : {};
}

export function ensureMedia3EventDispatcher(): void {
  const win = getMedia3Window();
  if (!win || dispatcherInstalled) return;
  dispatcherInstalled = true;
  win.__guoplayMedia3Event = (type, payloadJson) => {
    const payload = parsePayload(payloadJson);
    if (type === "pip") {
      setPipActive(Boolean(payload.active));
    }
    for (const listener of eventListeners) {
      try {
        listener(type as Media3EventType, payload as Media3EventMap[Media3EventType]);
      } catch {
        /* 事件回调异常不得中断后续监听器 */
      }
    }
  };
}

export function subscribeMedia3Events(listener: Media3EventListener): () => void {
  ensureMedia3EventDispatcher();
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

export function isMedia3PipActive(): boolean {
  return pipActiveState;
}

export function useMedia3Pip(): boolean {
  return useSyncExternalStore(
    (fn) => {
      ensureMedia3EventDispatcher();
      pipListeners.add(fn);
      return () => {
        pipListeners.delete(fn);
      };
    },
    () => pipActiveState,
    () => false,
  );
}

/** 将相对或原始播放地址转为本地代理 URL，供 ExoPlayer / Media3 直接拉流 */
export function resolveMedia3Url(src: string): string {
  if (!src) return "";
  return isLocalMedia(src) ? src : mediaUrl(src);
}

export function acquireMedia3Session(ownerId: number): Media3Bridge | null {
  ensureMedia3EventDispatcher();
  const bridge = getMedia3Bridge();
  if (!bridge) return null;
  activeOwnerId = ownerId;
  lastBoundsKey = "";
  syncRootClasses(true, pipActiveState);
  return bridge;
}

export function isMedia3SessionOwner(ownerId: number): boolean {
  return activeOwnerId === ownerId;
}

export function releaseMedia3Session(ownerId: number): void {
  if (activeOwnerId !== ownerId) return;
  activeOwnerId = 0;
  lastBoundsKey = "";
  // Do not overwrite pipActiveState here: PiP state is driven by native "pip" callbacks.
  syncRootClasses(false, pipActiveState);
  try {
    getMedia3Bridge()?.release();
  } catch {
    /* ignore bridge release failure */
  }
}

export function syncMedia3Bounds(
  ownerId: number,
  left: number,
  top: number,
  width: number,
  height: number,
  visible: boolean,
): void {
  if (activeOwnerId !== ownerId) return;
  const bridge = getMedia3Bridge();
  if (!bridge) return;
  const round = (n: number) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : 0);
  const l = visible ? round(left) : 0;
  const t = visible ? round(top) : 0;
  const w = visible ? Math.max(0, round(width)) : 0;
  const h = visible ? Math.max(0, round(height)) : 0;
  const v = visible && w > 0 && h > 0;
  const key = `${l}|${t}|${w}|${h}|${v ? 1 : 0}`;
  if (key === lastBoundsKey) return;
  lastBoundsKey = key;
  try {
    bridge.setBounds(l, t, w, h, v);
  } catch {
    /* ignore */
  }
}

export function enterMedia3Pip(): boolean {
  const bridge = getMedia3Bridge();
  if (!bridge) return false;
  try {
    const ok = Boolean(bridge.enterPip());
    if (ok) {
      // WebView 在 Activity 进入 PiP 时可能立刻暂停 JS/定时器，必须同步先挂上 is-media3-pip 以隐藏顶栏与详情区
      setPipActive(true);
    }
    return ok;
  } catch {
    return false;
  }
}
