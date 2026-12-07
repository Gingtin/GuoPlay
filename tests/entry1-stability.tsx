import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { api, setMediaProxy } from "../src/api";
import { queryClient } from "../src/queryClient";
import { applyLineChangedEvent, useStore } from "../src/store";
import Home from "../src/pages/Home";
import Profile from "../src/pages/Profile";
import Feed from "../src/components/Feed";
import type { Detail, Paged, PlayInfo, RankItem, VideoCard } from "../src/types";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const checks: string[] = [];
function assert(ok: unknown, label: string) {
  if (!ok) throw new Error(label);
  checks.push(label);
}

const originalFeed = api.feed;
const originalRank = api.rank;
const originalCategory = api.category;
const originalSearch = api.search;
const originalVideo = api.video;
const originalPlay = api.play;

const root = createRoot(document.querySelector("#fixture")!);

const makeCard = (id: number, title = `短剧 ${id}`): VideoCard => ({
  id,
  title,
  cover: "",
  tags: ["都市"],
  score: 9.1,
  episode_count: 10,
  total_episodes: 10,
  hot: 1000 + id,
  like_count: 10,
  collect_count: 5,
  comment_count: 2,
  is_finished: true,
  is_original: 0,
});

const makeDetail = (id: number, lineTag = "default"): Detail => ({
  id,
  title: `${lineTag}-详情-${id}`,
  description: "desc",
  cover: "",
  tags: ["都市"],
  score: 9.2,
  episode_count: 2,
  total_episodes: 2,
  episodes: [
    { ep_num: 1, title: "第1集", duration: 60, status: 1 },
    { ep_num: 2, title: "第2集", duration: 60, status: 1 },
  ],
  counts: { collect: 1, comment: 0, hot: 99, like: 2 },
  author: { id: 1, name: "作者" },
  is_finished: true,
  is_original: 0,
});

const makeRankItem = (id: number): RankItem => ({
  rank: 1,
  video_id: id,
  title: `热播-${id}`,
  cover: "",
  tags: ["战神"],
  score: 9.5,
  cate_name: "短剧",
  episode_count: 12,
  is_finished: true,
  metric_label: "热度",
  metric_value: 8888,
  metrics: { collect: 1, comment: 1, like: 1, play: 8888 },
});

const flushMicrotasks = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

try {
  setMediaProxy({
    mode: "http",
    origin: "http://127.0.0.1:18080",
    base: "http://127.0.0.1:18080/entry1-test",
  });
  useStore.setState({ mediaBase: "http://127.0.0.1:18080/entry1-test", mediaReady: true });
  useStore.getState().syncActiveLine("https://line-a.example.com", { clearCaches: true });

  // =========================================================================
  // (a) Home 在 "feed" <-> "hall" 之间多次来回切换，零 React Hook 顺序异常/崩溃
  // =========================================================================
  let currentLineTag = "lineA";
  let feedCalls = 0;
  let rankCalls = 0;

  api.feed = async (page = 1, size = 20): Promise<Paged<VideoCard>> => {
    feedCalls += 1;
    return {
      items: [makeCard(100 + page, `${currentLineTag}-feed-${page}`), makeCard(200 + page)],
      pagination: { page, pages: 10, size, total: 100 },
    };
  };
  api.rank = async (kind) => {
    rankCalls += 1;
    return { type: kind, items: [makeRankItem(301)] };
  };
  api.category = async (_cate, page = 1, size = 20) => ({
    items: [makeCard(400 + page)],
    pagination: { page, pages: 5, size, total: 50 },
  });
  api.search = async (q, page = 1, size = 20) => ({
    keyword: q,
    items: [makeCard(500 + page)],
    pagination: { page, pages: 5, size, total: 50 },
  });
  api.video = async (id) => makeDetail(id, currentLineTag);
  api.play = async (id, ep): Promise<PlayInfo> => ({
    id,
    ep_num: ep,
    duration: 60,
    title: `第${ep}集`,
    video_url: `http://127.0.0.1:18080/entry1-test/seg?u=${encodeURIComponent(`https://${currentLineTag}.example.com/v${id}_e${ep}.mp4`)}`,
  });

  useStore.getState().setHomeMode("hall");

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Home active bottomInset={0} wide={false} />
      </QueryClientProvider>,
    );
    await flushMicrotasks(6);
  });
  assert((document.body.textContent || "").includes("今日热播") && (document.body.textContent || "").includes("搜索剧名"), "Home renders Cinema Hall view");

  // 连续切换 homeMode 兼容状态 3 轮，确认标准影院大厅始终稳定渲染且零 Hook 异常
  for (let round = 1; round <= 3; round++) {
    await act(async () => {
      useStore.getState().setHomeMode("feed");
      await flushMicrotasks(6);
    });
    assert((document.body.textContent || "").includes("今日热播"), `round ${round}: Cinema Hall stays stable when uiMode=feed`);

    await act(async () => {
      useStore.getState().setHomeMode("hall");
      await flushMicrotasks(6);
    });
    assert((document.body.textContent || "").includes("今日热播"), `round ${round}: Cinema Hall renders cleanly on hall`);
  }
  assert(feedCalls >= 1 && rankCalls >= 1, "Home loads data via unified queries helpers");

  // =========================================================================
  // (b) Profile 反复切换 Tab 时复用 fetchVideoDetail 缓存，不重发 api.video 请求
  // =========================================================================
  queryClient.clear();
  const videoCallsById = new Map<number, number>();
  api.video = async (id) => {
    videoCallsById.set(id, (videoCallsById.get(id) || 0) + 1);
    return makeDetail(id, currentLineTag);
  };

  useStore.setState({
    sourceConfigured: true,
    favs: [1001, 1002],
    history: [
      { id: 1001, ep: 2, t: 18, dur: 60, at: Date.now() },
      { id: 1003, ep: 1, t: 10, dur: 60, at: Date.now() - 1000 },
    ],
  });

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Profile wide={false} />
      </QueryClientProvider>,
    );
    await flushMicrotasks(6);
  });

  assert(videoCallsById.get(1001) === 1 && videoCallsById.get(1002) === 1, "Profile fav tab fetches 1001 & 1002 once");

  const clickProfileTab = async (label: string) => {
    const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label);
    assert(!!btn, `found Profile tab button: ${label}`);
    await act(async () => {
      btn!.click();
      await flushMicrotasks(6);
    });
  };

  await clickProfileTab("观看历史");
  // 1001 已在 fav Tab 拉取过，应直接命中 fetchVideoDetail 缓存；只新增请求 1003
  assert(videoCallsById.get(1001) === 1, "Profile history tab reuses cached video 1001 without refetch");
  assert(videoCallsById.get(1003) === 1, "Profile history tab fetches uncached video 1003 once");

  // 来回反复切换 Tab，不应产生任何新的 api.video 请求
  await clickProfileTab("我的收藏");
  await clickProfileTab("观看历史");
  await clickProfileTab("我的收藏");
  assert(
    videoCallsById.get(1001) === 1 && videoCallsById.get(1002) === 1 && videoCallsById.get(1003) === 1,
    "Profile repeated tab switches reuse fetchVideoDetail cache with zero duplicate api.video calls",
  );

  // =========================================================================
  // (c) 已挂载 Feed 在外部触发 applyLineChangedEvent 后立即失效局部 playUrls 并按新线路取流
  // =========================================================================
  queryClient.clear();
  currentLineTag = "lineA";
  useStore.getState().syncActiveLine("https://line-a.example.com", { clearCaches: true });

  const playCalls: { id: number; ep: number; line: string }[] = [];
  api.play = async (id, ep): Promise<PlayInfo> => {
    playCalls.push({ id, ep, line: currentLineTag });
    return {
      id,
      ep_num: ep,
      duration: 60,
      title: `${currentLineTag}-第${ep}集`,
      video_url: `http://127.0.0.1:18080/entry1-test/seg?u=${encodeURIComponent(`https://${currentLineTag}.example.com/v${id}_e${ep}.mp4`)}`,
    };
  };

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <div style={{ position: "relative", width: 420, height: 780 }}>
          <Feed videoIds={[777, 778]} startIndex={0} mode="home" active bottomInset={0} />
        </div>
      </QueryClientProvider>,
    );
    await flushMicrotasks(6);
  });

  const videoElBefore = document.querySelector("video") as HTMLVideoElement | null;
  assert(!!videoElBefore, "Feed mounts VideoSurface on lineA");
  assert(playCalls.some((c) => c.id === 777 && c.ep === 1 && c.line === "lineA"), "Feed fetches playInfo on lineA");
  assert(
    decodeURIComponent(videoElBefore!.getAttribute("src") || "").includes("lineA.example.com"),
    "Feed initially plays lineA stream URL",
  );
  assert(
    (document.body.textContent || "").includes("lineA-详情-777"),
    "Feed initially renders lineA detail title",
  );

  // 外部线路切换（模拟设置页手动切线或后端推送 line:changed 事件）
  currentLineTag = "lineB";
  await act(async () => {
    applyLineChangedEvent({
      base: "https://line-b.example.com",
      previous: "https://line-a.example.com",
      reason: "auto_failover",
      session_cleared: false,
    });
    await flushMicrotasks(8);
  });

  const videoElAfter = document.querySelector("video") as HTMLVideoElement | null;
  assert(!!videoElAfter, "Feed stays mounted after external applyLineChangedEvent");
  assert(
    playCalls.some((c) => c.id === 777 && c.ep === 1 && c.line === "lineB"),
    "Feed immediately re-fetches playInfo on lineB after external line:changed",
  );
  assert(
    decodeURIComponent(videoElAfter!.getAttribute("src") || "").includes("lineB.example.com"),
    "Feed switches active video src to lineB URL without stale local playUrls",
  );
  assert(
    (document.body.textContent || "").includes("lineB-详情-777"),
    "Feed refreshes detail title to lineB without same-frame stale detail hit",
  );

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
  api.category = originalCategory;
  api.search = originalSearch;
  api.video = originalVideo;
  api.play = originalPlay;
}
