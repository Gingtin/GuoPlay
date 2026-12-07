import { forwardRef } from "react";
import { detectActiveBackend, type PlaybackEngineHandle } from "../player/types";
import Media3Surface from "./Media3Surface";
import WebVideoSurface from "./WebVideoSurface";

export type VideoHandle = PlaybackEngineHandle;

export type Props = {
  src: string;
  poster?: string;
  autoPlay?: boolean;
  active?: boolean;
  diagnosticContext?: Record<string, unknown>;
  muted?: boolean;
  loop?: boolean;
  fit?: "contain" | "cover";
  /** 缩放倍率与平移偏移（用于移动端竖屏下双指缩放横屏视频） */
  scale?: number;
  panX?: number;
  panY?: number;
  isGesturing?: boolean;
  /** 换源后重新套用，避免切集时音量/倍速被浏览器重置 */
  volume?: number;
  rate?: number;
  onTime?: (t: number) => void;
  onDuration?: (d: number) => void;
  onSize?: (w: number, h: number) => void;
  onPlaying?: () => void;
  onPause?: () => void;
  onWaiting?: () => void;
  onSeeked?: (paused: boolean) => void;
  onEnded?: () => void;
  onError?: (msg: string) => void;
  onClick?: () => void;
  className?: string;
};

/** 统一视频播放面：按运行时后端分发至 Android Media3 或 Web/Desktop hls.js 内核。 */
const VideoSurface = forwardRef<VideoHandle, Props>(function VideoSurface(props, ref) {
  if (detectActiveBackend() === "android-media3") {
    return <Media3Surface ref={ref} {...props} />;
  }
  return <WebVideoSurface ref={ref} {...props} />;
});

export default VideoSurface;
