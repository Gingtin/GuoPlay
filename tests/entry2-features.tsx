import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { api, setMediaProxy, type CacheStats } from "../src/api";
import { queryClient } from "../src/queryClient";
import { loadPersist, useStore } from "../src/store";
import Home from "../src/pages/Home";
import Profile from "../src/pages/Profile";
import Settings from "../src/pages/Settings";
import type { Detail, Paged, RankItem, VideoCard } from "../src/types";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const checks: string[] = [];
function assert(ok: unknown, label: string) {
  if (!ok) throw new Error(label);
  checks.push(label);
}

const originalFeed = api.feed;
const originalRank = api.rank;
const originalVideo = api.video;
const originalCacheStats = api.cacheStats;
const originalClearCache = api.clearCache;
const originalLineState = api.lineState;

const root = createRoot(document.querySelector("#fixture")!);

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

const makeCard = (id: number, title = `短剧-${id}`): VideoCard => ({
  id,
  title,
  cover: "",
  tags: ["都市"],
  score: 9.0,
  episode_count: 10,
  total_episodes: 10,
  hot: 500 + id,
  like_count: 1,
  collect_count: 1,
  comment_count: 0,
  is_finished: true,
  is_original: 0,
});

const makeDetail = (id: number): Detail => ({
  id,
  title: id === 15 ? `战神归来-${id}` : `甜宠剧-${id}`,
  description: "desc",
  cover: "",
  tags: id === 15 ? ["战神", "都市"] : ["甜宠"],
  score: 9.2,
  episode_count: 12,
  total_episodes: 12,
  episodes: [{ ep_num: 1, title: "第1集", duration: 60, status: 1 }],
  counts: { collect: 1, comment: 0, hot: 100, like: 2 },
  author: { id: 1, name: "作者" },
  is_finished: true,
  is_original: 0,
});

const makeRankItem = (id: number): RankItem => ({
  rank: 1,
  video_id: id,
  title: `热播-${id}`,
  cover: "",
  tags: ["逆袭"],
  score: 9.4,
  cate_name: "短剧",
  episode_count: 10,
  is_finished: true,
  metric_label: "热度",
  metric_value: 9999,
  metrics: { collect: 1, comment: 0, like: 1, play: 9999 },
});

try {
  setMediaProxy({
    mode: "http",
    origin: "http://127.0.0.1:18080",
    base: "http://127.0.0.1:18080/entry2-test",
  });
  useStore.setState({ mediaBase: "http://127.0.0.1:18080/entry2-test", mediaReady: true });
  useStore.getState().syncActiveLine("https://line-a.example.com", { clearCaches: true });

  // =========================================================================
  // 1. store: playbackRate 持久化、skipRules 导出/导入与 LRU 上限、getProgress/removeHistory/removeFav
  // =========================================================================
  localStorage.clear();
  useStore.setState({
    favs: [101, 102],
    history: [
      { id: 101, ep: 3, t: 25, dur: 60, at: 2000 },
      { id: 102, ep: 1, t: 59, dur: 60, at: 1000 },
    ],
    skipRules: {},
    playbackRate: 1,
  });

  useStore.getState().setPlaybackRate(1.5);
  assert(useStore.getState().playbackRate === 1.5, "store updates playbackRate to 1.5");
  assert(loadPersist().playbackRate === 1.5, "playbackRate persists to localStorage");
  useStore.getState().setPlaybackRate(99);
  assert(useStore.getState().playbackRate === 1, "invalid playbackRate falls back to 1");

  const p101 = useStore.getState().getProgress(101);
  assert(p101?.ep === 3 && p101?.t === 25, "getProgress returns stored WatchProgress");

  useStore.getState().removeFav(102);
  assert(!useStore.getState().favs.includes(102) && useStore.getState().favs.includes(101), "removeFav removes single fav");
  useStore.getState().removeHistory(102);
  assert(!useStore.getState().history.some((h) => h.id === 102), "removeHistory removes single history item");

  // 写入 105 条 skipRules，验证 LRU 上限 100 条
  for (let i = 1; i <= 105; i++) {
    useStore.getState().setSkipRule(i, { head: 10 + (i % 5), tail: 15 });
  }
  const ruleKeys = Object.keys(useStore.getState().skipRules);
  assert(ruleKeys.length === 100, `skipRules enforces LRU cap of 100 (got ${ruleKeys.length})`);

  const exportedJson = useStore.getState().exportUserData();
  const parsedExport = JSON.parse(exportedJson);
  assert(
    parsedExport.skipRules && Object.keys(parsedExport.skipRules).length === 100,
    "exportUserData includes skipRules",
  );

  useStore.setState({ skipRules: {} });
  const importRes = useStore.getState().importUserData({
    version: 1,
    skipRules: {
      888: { head: 12, tail: 18, at: Date.now() },
      889: { head: 8, at: Date.now() },
    },
  });
  assert(importRes.ok && importRes.count === 2, "importUserData merges incoming skipRules");
  assert(useStore.getState().skipRules[888]?.head === 12 && useStore.getState().skipRules[888]?.tail === 18, "skipRules imported accurately");

  // =========================================================================
  // 2. Home 新版分段开关（选剧 / 刷剧）切换零崩溃
  // =========================================================================
  api.feed = async (page = 1, size = 20): Promise<Paged<VideoCard>> => ({
    items: [makeCard(100 + page)],
    pagination: { page, pages: 10, size, total: 100 },
  });
  api.rank = async (kind) => ({ type: kind, items: [makeRankItem(201)] });
  api.video = async (id) => makeDetail(id);

  useStore.getState().setHomeMode("hall");
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Home active bottomInset={0} wide={false} />
      </QueryClientProvider>,
    );
    await flushMicrotasks();
  });

  const clickTab = async (name: string) => {
    const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) => el.textContent?.trim() === name) as HTMLElement | undefined;
    assert(!!tab, `found Home segmented tab: ${name}`);
    await act(async () => {
      tab!.click();
      await flushMicrotasks();
    });
  };

  await clickTab("刷剧");
  assert(useStore.getState().homeMode === "feed", "Home segmented tab switches hall -> feed");
  await clickTab("选剧");
  assert(useStore.getState().homeMode === "hall", "Home segmented tab switches feed -> hall");
  await clickTab("刷剧");
  await clickTab("选剧");
  assert((document.body.textContent || "").includes("今日热播"), "Home repeated segmented tab switches zero crash");

  // =========================================================================
  // 3. Profile 解除 12 条截断 + 过滤 + Modal 清空历史
  // =========================================================================
  queryClient.clear();
  const manyIds = Array.from({ length: 16 }, (_, i) => i + 1);
  useStore.setState({
    sourceConfigured: true,
    favs: manyIds,
    history: manyIds.map((id, i) => ({
      id,
      ep: 2,
      t: id === 15 ? 58 : 20, // id=15 已看完，其余追剧中
      dur: 60,
      at: Date.now() - i * 1000,
    })),
  });

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Profile wide={false} />
      </QueryClientProvider>,
    );
    await flushMicrotasks(12);
  });

  assert((document.body.textContent || "").includes("战神归来-15"), "Profile loads beyond 12 items (15th item visible)");
  assert((document.body.textContent || "").includes("甜宠剧-16"), "Profile loads beyond 12 items (16th item visible)");

  // 过滤胶囊：已看完 -> 仅剩 15
  const finishedBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "已看完");
  assert(!!finishedBtn, "Profile renders 已看完 filter pill");
  await act(async () => {
    finishedBtn!.click();
    await flushMicrotasks();
  });
  assert(
    (document.body.textContent || "").includes("战神归来-15") && !(document.body.textContent || "").includes("甜宠剧-16"),
    "Profile 已看完 filter shows completed item only",
  );

  // 重置为全部并用关键词筛选
  const allBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "全部");
  await act(async () => {
    allBtn!.click();
    await flushMicrotasks();
  });
  const filterInput = document.querySelector('input[aria-label="筛选剧名或标签"]') as HTMLInputElement | null;
  assert(!!filterInput, "Profile renders keyword filter input");
  // 使用 native value setter 触发 React controlled onChange
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(filterInput, "战神");
    filterInput!.dispatchEvent(new Event("input", { bubbles: true }));
    await flushMicrotasks();
  });
  assert(
    (document.body.textContent || "").includes("战神归来-15") && !(document.body.textContent || "").includes("甜宠剧-1"),
    "Profile keyword filter narrows results accurately",
  );

  // 切到观看历史并用应用内 Modal 清空
  const historyTabBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "观看历史");
  await act(async () => {
    historyTabBtn!.click();
    await flushMicrotasks();
  });
  const clearHistBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("清空"));
  assert(!!clearHistBtn, "Profile history tab shows clear button");
  await act(async () => {
    clearHistBtn!.click();
    await flushMicrotasks();
  });
  assert((document.body.textContent || "").includes("确定清空"), "Profile clear history opens in-app Modal");
  const confirmClearBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "确定清空");
  await act(async () => {
    confirmClearBtn!.click();
    await flushMicrotasks();
  });
  assert(useStore.getState().history.length === 0, "Profile Modal confirms and clears history");

  // =========================================================================
  // 4. Settings: cacheStats 分级清理 + 导出降级弹窗
  // =========================================================================
  let statsState: CacheStats = {
    images: { count: 12, bytes: 2 * 1024 * 1024 },
    media: { count: 4, bytes: 4 * 1024 * 1024 },
    logs: { bytes: 512 * 1024 },
    total_bytes: 6 * 1024 * 1024 + 512 * 1024,
  };
  const clearedScopes: string[] = [];

  api.lineState = async () => ({
    base: "https://line-a.example.com",
    default: "https://line-a.example.com",
    fixed: [],
  });
  api.cacheStats = async () => ({ ...statsState });
  api.clearCache = async (scope = "all") => {
    clearedScopes.push(scope);
    if (scope === "images") {
      statsState = { ...statsState, images: { count: 0, bytes: 0 }, total_bytes: statsState.media.bytes + statsState.logs.bytes };
    } else if (scope === "all") {
      statsState = { images: { count: 0, bytes: 0 }, media: { count: 0, bytes: 0 }, logs: { bytes: 0 }, total_bytes: 0 };
    }
  };

  // 模拟剪贴板不可用，触发导出降级弹窗
  const origClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: () => Promise.reject(new Error("clipboard blocked")),
    },
  });

  await act(async () => {
    root.render(<Settings onBack={() => {}} wide={false} />);
    await flushMicrotasks();
  });

  const exportBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "导出备份");
  assert(!!exportBtn, "Settings renders 导出备份 button");
  await act(async () => {
    exportBtn!.click();
    await flushMicrotasks();
  });
  assert((document.body.textContent || "").includes("离线备份数据"), "Settings opens fallback export Modal when clipboard fails");
  assert((document.body.textContent || "").includes("下载文件"), "Settings fallback export Modal includes file download button");

  // 关闭导出弹窗
  const closeExportBtn = document.querySelector('button[aria-label="关闭导出弹窗"]') as HTMLButtonElement | null;
  assert(!!closeExportBtn, "Settings fallback export Modal has close button");
  await act(async () => {
    closeExportBtn!.click();
    await flushMicrotasks();
  });
  // 打开清理缓存弹窗
  const openClearBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("清理缓存"));
  assert(!!openClearBtn, "Settings renders 清理缓存 entry");
  await act(async () => {
    openClearBtn!.click();
    await flushMicrotasks();
  });
  assert((document.body.textContent || "").includes("12 张"), "Settings cache modal renders image cache count");
  assert((document.body.textContent || "").includes("4 项"), "Settings cache modal renders media cache count");

  const clearButtons = Array.from(document.querySelectorAll("button")).filter((b) => b.textContent?.trim() === "清理");
  assert(clearButtons.length === 3, "Settings cache modal renders 3 scoped clear buttons");
  await act(async () => {
    (clearButtons[0] as HTMLButtonElement).click();
    await flushMicrotasks();
  });
  assert(clearedScopes.includes("images"), "Settings scoped clear invokes clearCache('images')");
  assert((document.body.textContent || "").includes("0 张"), "Settings cache modal refreshes stats after scoped clear");

  const clearAllBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "全部清理");
  assert(!!clearAllBtn, "Settings cache modal renders 全部清理 button");
  await act(async () => {
    clearAllBtn!.click();
    await flushMicrotasks();
  });
  assert(clearedScopes.includes("all"), "Settings clear all invokes clearCache('all')");

  Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });

  // =========================================================================
  // 5. 静音音量兜底：当 volume === 0 时取消静音自动恢复默认音量 0.7
  // =========================================================================
  useStore.getState().setVolume(0);
  assert(useStore.getState().volume === 0 && useStore.getState().muted === true, "setVolume(0) sets muted=true and volume=0");
  useStore.getState().setMuted(false);
  assert(useStore.getState().muted === false && useStore.getState().volume === 0.7, "setMuted(false) restores volume=0.7 when volume===0");

  document.querySelector("#results")!.textContent = JSON.stringify({ passed: checks.length, failed: 0, checks });
} catch (error) {
  document.querySelector("#results")!.textContent = JSON.stringify({
    passed: checks.length,
    failed: 1,
    error: String(error instanceof Error ? error.stack || error.message : error),
    checks,
  });
} finally {
  await act(async () => root.unmount());
  api.feed = originalFeed;
  api.rank = originalRank;
  api.video = originalVideo;
  api.cacheStats = originalCacheStats;
  api.clearCache = originalClearCache;
  api.lineState = originalLineState;
}
