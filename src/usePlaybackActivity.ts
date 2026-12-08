import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import type Hls from "hls.js";

/** Whether the given video element is currently the active Picture-in-Picture element. */
export function isInActivePip(video?: HTMLVideoElement | null): boolean {
  return Boolean(video && typeof document !== "undefined" && document.pictureInPictureElement === video);
}

function isHiddenWithoutPip(video?: HTMLVideoElement | null): boolean {
  return typeof document !== "undefined" && document.hidden && !isInActivePip(video);
}

/** Keep asynchronous autoplay and error recovery subject to the latest page activity. */
export function usePlaybackActivity(
  videoRef: RefObject<HTMLVideoElement | null>, hlsRef: RefObject<Hls | null>,
  { active, autoPlay, src, trace }: { active: boolean; autoPlay: boolean; src: string; trace: (event: string, data?: Record<string, unknown>) => void },
) {
  const latest = useRef({ active, trace }); latest.current = { active, trace };
  const wanted = useRef(autoPlay);
  const mounted = useRef(true);
  const previous = useRef(active);
  useLayoutEffect(() => { wanted.current = autoPlay; }, [src, autoPlay]);

  const play = useCallback((source: string, automatic = false) => {
    const v = videoRef.current;
    if (!v) return;
    const hidden = isHiddenWithoutPip(v);
    if (!mounted.current || !latest.current.active || hidden || (automatic && !wanted.current)) {
      // Preserve explicit user intent when blocked only by background visibility so returning to foreground can resume.
      if (!automatic && mounted.current && latest.current.active && hidden) {
        wanted.current = true;
      }
      latest.current.trace("play.blocked", {
        source,
        inactive: !latest.current.active,
        hidden,
        play_wanted: wanted.current,
      });
      return;
    }
    wanted.current = true;
    const hls = hlsRef.current;
    if (hls?.levels.length && !hls.loadingEnabled) hls.startLoad(v.currentTime);
    latest.current.trace("play.request", { source });
    v.play().then(() => {
      // The page may have changed or become hidden while play() was pending.
      if (!mounted.current || !latest.current.active || isHiddenWithoutPip(v)) v.pause();
    }).catch(e => latest.current.trace("play.rejected", { source, error_name: e?.name }));
  }, []);
  const playRef = useRef(play);
  playRef.current = play;
  const pause = useCallback((source = "handle") => {
    wanted.current = false;
    latest.current.trace("pause.request", { source });
    videoRef.current?.pause();
  }, []);

  useLayoutEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    mounted.current = true;
    const hls = hlsRef.current;
    if (!active) {
      // Include pauses made through native/PiP controls, which bypass our buttons.
      if (v.readyState >= 2) wanted.current = !v.paused;
      v.pause();
      // Let an in-flight manifest finish, but stop fragment loading for hidden pages.
      if (hls?.levels.length) hls.stopLoad();
      latest.current.trace("page.suspended", { play_wanted: wanted.current });
    } else if (!previous.current) {
      if (!isHiddenWithoutPip(v)) {
        if (hls?.levels.length && !hls.loadingEnabled) hls.startLoad(v.currentTime);
        if (wanted.current && (hls?.levels.length || v.readyState > 0)) play("page_active", true);
      }
    }
    previous.current = active;
  }, [active, play]);

  useLayoutEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const guard = () => {
      const hidden = isHiddenWithoutPip(v);
      if (latest.current.active && !hidden) return;
      latest.current.trace("play.blocked", {
        source: "media_event",
        inactive: !latest.current.active,
        hidden,
      });
      v.pause();
      if (hlsRef.current?.levels.length) hlsRef.current.stopLoad();
    };
    v.addEventListener("play", guard);
    v.addEventListener("playing", guard);

    const onVisibilityChange = () => {
      const vid = videoRef.current;
      const hls = hlsRef.current;
      if (document.hidden) {
        const inPip = isInActivePip(vid);
        if (!inPip) {
          if (vid && !vid.paused) {
            wanted.current = true;
            vid.pause();
          }
          if (hls?.levels.length) {
            try { hls.stopLoad(); } catch { /* ignore */ }
          }
        }
        latest.current.trace("app.visibility_hidden", { pip: inPip });
      } else {
        const inPip = isInActivePip(vid);
        if (inPip && vid && vid.readyState >= 2) {
          wanted.current = !vid.paused;
        }
        if (mounted.current && latest.current.active) {
          if (hls?.levels.length && !hls.loadingEnabled) {
            try { hls.startLoad(vid?.currentTime || -1); } catch { /* ignore */ }
          }
          if (wanted.current && vid && vid.paused) {
            playRef.current("visibility_visible", true);
          }
        }
        latest.current.trace("app.visibility_visible", { pip: inPip });
      }
    };
    const onLeavePip = () => {
      const vid = videoRef.current;
      const hls = hlsRef.current;
      if (!document.hidden) return;
      if (vid && !vid.paused) {
        wanted.current = true;
        vid.pause();
      }
      if (hls?.levels.length) {
        try { hls.stopLoad(); } catch { /* ignore */ }
      }
      latest.current.trace("app.pip_closed_while_hidden");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    v.addEventListener("leavepictureinpicture", onLeavePip);

    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      v.removeEventListener("leavepictureinpicture", onLeavePip);
      v.removeEventListener("play", guard);
      v.removeEventListener("playing", guard);
      v.pause();
    };
  }, []);
  return { play, pause, isActive: () => mounted.current && latest.current.active };
}
