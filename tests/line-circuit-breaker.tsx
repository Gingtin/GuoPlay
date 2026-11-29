import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { api, type LineFailoverResult, type LineState } from "../src/api";
import { AppProvider, applyLineChangedEvent, useStore } from "../src/store";
import { getActiveLineKey, queryKeys } from "../src/queries";
import { queryClient } from "../src/queryClient";
import LinePicker, { formatCooldown } from "../src/components/LinePicker";
import { performFeedLineFailover } from "../src/components/Feed";
import type { User } from "../src/types";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const checks: string[] = [];
function assert(ok: unknown, label: string) {
  if (!ok) throw new Error(label);
  checks.push(label);
}

const originalBoot = api.boot;
const originalLineState = api.lineState;
const originalLineSet = api.lineSet;
const originalLineMirrors = api.lineMirrors;
const originalLineResetHealth = api.lineResetHealth;
const originalLineFailover = api.lineFailover;

const root = createRoot(document.querySelector("#fixture")!);

try {
  // 0. formatCooldown 格式化检查
  assert(formatCooldown(45) === "45s", "formatCooldown seconds");
  assert(formatCooldown(1700) === "28m 20s", "formatCooldown minutes");
  assert(formatCooldown(86400) === "24h", "formatCooldown hours");
  assert(formatCooldown(85200) === "23h 40m", "formatCooldown hours+minutes");

  // 1. boot 同步 activeLineKey + lineBase，以及 line:changed 事件失效 play/video 缓存与按需清会话
  const fakeUser: User = { id: 7, username: "tester", nickname: "tester", avatar: "", avatar_color: "#60cdff" };
  api.boot = async () => ({
    user: fakeUser,
    logged_in: true,
    base: "https://line-a.example",
    source_profile: {
      configured: true,
      activeSpaceId: "default",
      spaces: [{
        id: "default", name: "默认片库", uiMode: "hall", theme: "dark", locked: false,
        pinSet: false, providerType: "standard-content", baseUrl: "https://line-a.example", lineCount: 1,
      }],
    },
    strict_security: true,
    media_proxy: { mode: "http", origin: "http://127.0.0.1:18080", base: "http://127.0.0.1:18080/tok" },
  });

  await act(async () => {
    root.render(<AppProvider><div /></AppProvider>);
    await Promise.resolve();
  });

  assert(useStore.getState().lineBase === "https://line-a.example", "boot populates store lineBase");
  assert(getActiveLineKey() === "https://line-a.example", "boot syncs activeLineKey");
  assert(useStore.getState().user?.id === 7, "boot restores logged-in user");

  // 预置旧线路缓存
  queryClient.setQueryData(queryKeys.play(101, 1), { id: 101, ep_num: 1, video_url: "https://old/a.m3u8" });
  queryClient.setQueryData(queryKeys.video(101), { id: 101, title: "old" });
  assert(!!queryClient.getQueryData(queryKeys.play(101, 1)), "play cache seeded");

  // 触发后端游客自动容灾（session_cleared=false）：更新线路 + 清缓存，不误清 user
  await act(async () => {
    applyLineChangedEvent({
      base: "https://line-b.example",
      previous: "https://line-a.example",
      reason: "auto_failover",
      session_cleared: false,
    });
  });
  assert(useStore.getState().lineBase === "https://line-b.example", "line:changed updates lineBase");
  assert(getActiveLineKey() === "https://line-b.example", "line:changed updates activeLineKey");
  assert(queryClient.getQueryData(queryKeys.play(101, 1, "https://line-a.example")) === undefined, "line:changed removes old play cache");
  assert(queryClient.getQueryData(queryKeys.video(101)) === undefined, "line:changed removes old video cache");
  assert(useStore.getState().user?.id === 7, "line:changed with session_cleared=false preserves user");

  // 触发带 session_cleared=true 的切换事件：必须清理 user
  await act(async () => {
    applyLineChangedEvent({
      base: "https://m1.example.com",
      previous: "https://line-b.example",
      reason: "manual",
      session_cleared: true,
    });
  });
  assert(useStore.getState().user === null, "line:changed with session_cleared=true clears user");

  // 2. Feed.performFeedLineFailover 校验 session_cleared 分支与缓存失效
  useStore.getState().setUser(fakeUser);
  useStore.getState().syncActiveLine("https://line-a.example", { clearCaches: false });
  queryClient.setQueryData(queryKeys.play(202, 1), { id: 202, ep_num: 1, video_url: "https://old/b.m3u8" });

  let switchedCount = 0;
  api.lineFailover = async (): Promise<LineFailoverResult> => ({
    previous: "https://line-a.example",
    next: "https://line-b.example",
    session_cleared: false,
    fallback_mode: false,
    health: null,
  });
  await act(async () => {
    await performFeedLineFailover({
      syncActiveLine: useStore.getState().syncActiveLine,
      toast: useStore.getState().toast,
      onSwitched: () => { switchedCount += 1; },
    });
  });
  assert(switchedCount === 1, "performFeedLineFailover invokes onSwitched");
  assert(useStore.getState().lineBase === "https://line-b.example", "performFeedLineFailover updates lineBase");
  assert(useStore.getState().user?.id === 7, "performFeedLineFailover preserves user when session_cleared=false");
  assert(queryClient.getQueryData(queryKeys.play(202, 1, "https://line-a.example")) === undefined, "performFeedLineFailover clears play cache");

  api.lineFailover = async (): Promise<LineFailoverResult> => ({
    previous: "https://line-b.example",
    next: "https://m1.example.com",
    session_cleared: true,
    fallback_mode: true,
    health: null,
  });
  await act(async () => {
    await performFeedLineFailover({
      syncActiveLine: useStore.getState().syncActiveLine,
      toast: useStore.getState().toast,
      onSwitched: () => { switchedCount += 1; },
    });
  });
  assert(useStore.getState().user === null, "performFeedLineFailover clears user when session_cleared=true");
  assert(useStore.getState().lineBase === "https://m1.example.com", "performFeedLineFailover switches to fallback mirror");

  // 3. LinePicker UI：熔断/冷却倒计时/待试探/EWMA 展示与一键重置熔断
  const now = Date.now();
  const penalizedState: LineState = {
    base: "https://line-a.example",
    default: "https://line-a.example",
    has_penalized: true,
    fixed: [
      {
        name: "固定线路 2",
        url: "https://line-b.example",
        host: "line-b.example",
        health: {
          origin: "https://line-b.example",
          kind: "fixed",
          status: "cooling",
          penalty_level: 1,
          consecutive_failures: 0,
          ewma_latency_ms: 420,
          cooldown_until_ms: now + 125_000,
          cooldown_remaining_sec: 125,
          total_success: 3,
          total_failure: 2,
          last_success_at_ms: now - 5000,
          last_failure_at_ms: now - 1000,
          last_error_kind: "upstream_status",
        },
      },
      {
        name: "固定线路 1",
        url: "https://line-a.example",
        host: "line-a.example",
        health: {
          origin: "https://line-a.example",
          kind: "fixed",
          status: "healthy",
          penalty_level: 0,
          consecutive_failures: 0,
          ewma_latency_ms: 120,
          cooldown_until_ms: null,
          cooldown_remaining_sec: 0,
          total_success: 10,
          total_failure: 0,
          last_success_at_ms: now - 1000,
          last_failure_at_ms: null,
          last_error_kind: null,
        },
      },
    ],
    mirrors: [
      {
        url: "https://m-disabled.example.com",
        host: "m-disabled.example.com",
        health: {
          origin: "https://m-disabled.example.com",
          kind: "mirror",
          status: "disabled",
          penalty_level: 3,
          consecutive_failures: 0,
          ewma_latency_ms: null,
          cooldown_until_ms: null,
          cooldown_remaining_sec: 0,
          total_success: 0,
          total_failure: 6,
          last_success_at_ms: null,
          last_failure_at_ms: now - 2000,
          last_error_kind: "challenge_or_waf",
        },
      },
      {
        url: "https://m-half.example.com",
        host: "m-half.example.com",
        health: {
          origin: "https://m-half.example.com",
          kind: "mirror",
          status: "half_open",
          penalty_level: 1,
          consecutive_failures: 0,
          ewma_latency_ms: 210,
          cooldown_until_ms: now - 1000,
          cooldown_remaining_sec: 0,
          total_success: 1,
          total_failure: 2,
          last_success_at_ms: now - 9000,
          last_failure_at_ms: now - 4000,
          last_error_kind: "timeout",
        },
      },
    ],
  };

  let resetCalls = 0;
  api.lineState = async () => penalizedState;
  api.lineMirrors = async () => ({ source: "test", items: penalizedState.mirrors || [] });
  api.lineSet = async (u: string) => u;
  api.lineResetHealth = async () => {
    resetCalls += 1;
    return {
      ...penalizedState,
      has_penalized: false,
      fixed: penalizedState.fixed.map((it) => ({
        ...it,
        health: it.health ? { ...it.health, status: "healthy", penalty_level: 0, cooldown_until_ms: null, cooldown_remaining_sec: 0 } : null,
      })),
      mirrors: (penalizedState.mirrors || []).map((it) => ({
        ...it,
        health: it.health ? { ...it.health, status: "healthy", penalty_level: 0, cooldown_until_ms: null, cooldown_remaining_sec: 0 } : null,
      })),
    };
  };

  await act(async () => {
    root.render(<LinePicker open onClose={() => {}} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const text = document.body.textContent || "";
  assert(text.includes("120ms"), "LinePicker renders EWMA latency");
  assert(text.includes("冷却 2m"), "LinePicker renders cooling countdown badge");
  assert(text.includes("待试探"), "LinePicker renders half_open badge");
  assert(text.includes("已熔断"), "LinePicker renders disabled badge");
  assert(text.includes("一键重置熔断"), "LinePicker shows bulk reset button when penalized");
  assert(
    text.indexOf("固定线路 1") < text.indexOf("固定线路 2"),
    "LinePicker sorts healthy fixed line before cooling fixed line",
  );
  assert(
    text.indexOf("m-half.example.com") < text.indexOf("m-disabled.example.com"),
    "LinePicker sorts half_open mirror before disabled mirror",
  );

  const resetBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("一键重置熔断"));
  assert(!!resetBtn, "found bulk reset button");
  await act(async () => {
    resetBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  assert(resetCalls === 1, "clicking reset invokes api.lineResetHealth");
  assert(document.querySelectorAll('[data-line-status="disabled"]').length === 0, "disabled badge cleared after reset");
  assert(document.querySelectorAll('[data-line-status="cooling"]').length === 0, "cooling badge cleared after reset");
  const afterResetText = document.body.textContent || "";
  assert(!afterResetText.includes("一键重置熔断"), "bulk reset button hidden when all healthy");

  document.querySelector("#results")!.textContent = JSON.stringify({ passed: checks.length, failed: 0, checks });
} catch (error) {
  document.querySelector("#results")!.textContent = JSON.stringify({
    passed: checks.length,
    failed: 1,
    error: String(error),
    checks,
  });
} finally {
  await act(async () => root.unmount());
  api.boot = originalBoot;
  api.lineState = originalLineState;
  api.lineSet = originalLineSet;
  api.lineMirrors = originalLineMirrors;
  api.lineResetHealth = originalLineResetHealth;
  api.lineFailover = originalLineFailover;
}
