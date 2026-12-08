import { useEffect, useState } from "react";
import { ILockF } from "../icons";

/** Shield pointer input and playback shortcuts without pausing the media. */
export default function PlaybackLock({ active, onUnlock }: { active: boolean; onUnlock: () => void }) {
  useEffect(() => {
    if (!active) return;
    const block = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable='true'], [data-playback-unlock]")) return;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if ([" ", "Enter", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "f", "t", "m", "l", "s", "c", "e"].includes(key)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", block, true);
    return () => window.removeEventListener("keydown", block, true);
  }, [active]);

  const [awake, setAwake] = useState(true);
  const [shift, setShift] = useState({ x: 0, y: 0 });
  useEffect(() => {
    if (!active) { setAwake(true); return; }
    if (!awake) return;
    const t = window.setTimeout(() => setAwake(false), 2600);
    return () => window.clearTimeout(t);
  }, [active, awake]);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => {
      setShift((s) => ({ x: s.x === 0 ? -2 : 0, y: s.y === 0 ? 2 : s.y === 2 ? -2 : 0 }));
    }, 45000);
    return () => window.clearInterval(id);
  }, [active]);

  return <div data-playback-lock-shield className="absolute inset-0 z-50" style={{ touchAction: "none" }}
    onPointerDown={e => { e.stopPropagation(); setAwake(true); }}
    onClick={e => { e.stopPropagation(); setAwake(true); }}
    onWheel={e => e.stopPropagation()}>
    <button type="button" data-playback-unlock aria-label="解锁播放控制" title="解锁播放控制" aria-pressed
      onClick={onUnlock}
      className={`playback-unlock absolute right-4 top-1/2 w-11 h-11 rounded-full flex items-center justify-center transition-opacity duration-300 ${awake ? "opacity-100" : "opacity-10"}`}
      style={{ transform: `translate(${shift.x}px, calc(-50% + ${shift.y}px))` }}>
      <ILockF size={19} />
    </button>
  </div>;
}
