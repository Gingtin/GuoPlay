import { platform } from "../api";

export type PlaybackBackendId = "web-hls" | "android-media3" | "desktop-mpv" | "ios-avplayer";

export type PlaybackCapabilities = {
  backend: PlaybackBackendId;
  supportsPip: boolean;
  supportsNativeFullscreen: boolean;
  supportsAudioTracks: boolean;
  supportsHardwareHevc: boolean;
};

export type PlaybackEngineHandle = {
  el: () => HTMLVideoElement | null;
  play: () => void;
  pause: () => void;
  toggle: () => void;
  seek: (t: number, sourceOrAutoResume?: string | boolean) => void;
  trace: (event: string, data?: Record<string, unknown>) => void;
  rate: (r: number) => void;
  mute: (m: boolean) => void;
  volume: (v: number) => void;
  reload: () => void;
  capabilities: () => PlaybackCapabilities;
  isPaused?: () => boolean;
  currentTime?: () => number;
  enterPip?: () => boolean;
};

type MaybeNativeBackendWindow = Window & {
  __GUOPLAY_MEDIA3__?: { isAvailable?: () => boolean };
  __GUOPLAY_MPV__?: unknown;
};

/** 检测当前激活的播放内核（Android 注入 `__GUOPLAY_MEDIA3__` 时走原生 Media3，否则回退 `web-hls`） */
export function detectActiveBackend(): PlaybackBackendId {
  const win = typeof window !== "undefined" ? (window as MaybeNativeBackendWindow) : null;
  if (platform === "android") {
    try {
      if (win?.__GUOPLAY_MEDIA3__?.isAvailable?.()) {
        return "android-media3";
      }
    } catch {
      /* 忽略探测桥接异常，回退 web-hls */
    }
  }
  if ((platform === "windows" || platform === "macos" || platform === "linux") && win?.__GUOPLAY_MPV__) {
    return "desktop-mpv";
  }
  return "web-hls";
}

export function getPlaybackCapabilities(): PlaybackCapabilities {
  const backend = detectActiveBackend();
  const supportsPip =
    backend !== "web-hls" ||
    (typeof document !== "undefined" && Boolean(document.pictureInPictureEnabled));
  return {
    backend,
    supportsPip,
    supportsNativeFullscreen: backend !== "web-hls" || platform !== "android",
    supportsAudioTracks: backend === "android-media3" || backend === "desktop-mpv",
    supportsHardwareHevc: backend !== "web-hls" || platform === "ios" || platform === "macos",
  };
}
