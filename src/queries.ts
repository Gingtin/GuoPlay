import { queryClient } from "./queryClient";
import { api } from "./api";
import type { Detail, PlayInfo, Post, RankItem, VideoCard, Paged } from "./types";

let activeLineBase = "default";
let activeSpaceId = "default";
let activeSourceEpoch = 0;

const DEFAULT_STALE_TIME = 2 * 60 * 1000;
const DETAIL_STALE_TIME = 5 * 60 * 1000;

/** 获取当前用于缓存隔离的线路标识 */
export function getActiveLineKey(): string {
  return activeLineBase;
}

/** 更新当前用于缓存隔离的线路标识 */
export function setActiveLineKey(base: string): void {
  activeLineBase = base || "default";
}

export function setActiveSpaceKey(spaceId: string): void {
  activeSpaceId = spaceId || "default";
}

export function getActiveSpaceKey(): string {
  return activeSpaceId;
}

export function setActiveSourceEpoch(epoch: number): void {
  activeSourceEpoch = Number.isFinite(epoch) ? epoch : 0;
}

export function getActiveSourceEpoch(): number {
  return activeSourceEpoch;
}

export function cancelContentQueries(): void {
  void queryClient.cancelQueries();
}

export async function clearContentCaches(): Promise<void> {
  const cancelling = queryClient.cancelQueries();
  queryClient.clear();
  await cancelling;
}

async function runScopedQuery<T>(spaceId: string, sourceEpoch: number, fn: () => Promise<T>): Promise<T> {
  const result = await fn();
  if (activeSpaceId !== spaceId || activeSourceEpoch !== sourceEpoch) {
    throw new Error("空间已切换，请求已过期");
  }
  return result;
}

/** 切线后彻底清除并失效播放地址缓存，防止返回旧线路链接 */
export function clearPlayInfoCache(): void {
  queryClient.removeQueries({ queryKey: ["play"] });
  void queryClient.invalidateQueries({ queryKey: ["play"] });
}

/** 切线后统一清除并失效受线路作用域影响的播放与内容缓存 */
export function clearLineScopedCaches(): void {
  const prefixes = ["play", "feed", "category", "rank", "search", "posts", "post", "video"] as const;
  for (const prefix of prefixes) {
    void queryClient.cancelQueries({ queryKey: [prefix] });
    queryClient.removeQueries({ queryKey: [prefix] });
  }
}

export const queryKeys = {
  feed: (page: number, size = 20, lineKey = activeLineBase, spaceId = activeSpaceId, sourceEpoch = activeSourceEpoch) =>
    ["feed", spaceId, sourceEpoch, lineKey, page, size] as const,
  category: (cate: string, page: number, size = 20, lineKey = activeLineBase, spaceId = activeSpaceId, sourceEpoch = activeSourceEpoch) =>
    ["category", spaceId, sourceEpoch, lineKey, cate, page, size] as const,
  rank: (kind: string, lineKey = activeLineBase, spaceId = activeSpaceId, sourceEpoch = activeSourceEpoch) =>
    ["rank", spaceId, sourceEpoch, lineKey, kind] as const,
  search: (q: string, page: number, size = 20, lineKey = activeLineBase, spaceId = activeSpaceId, sourceEpoch = activeSourceEpoch) =>
    ["search", spaceId, sourceEpoch, lineKey, q, page, size] as const,
  posts: (page: number, size = 20, lineKey = activeLineBase, spaceId = activeSpaceId, sourceEpoch = activeSourceEpoch) =>
    ["posts", spaceId, sourceEpoch, lineKey, page, size] as const,
  post: (id: number, lineKey = activeLineBase, spaceId = activeSpaceId, sourceEpoch = activeSourceEpoch) =>
    ["post", spaceId, sourceEpoch, lineKey, id] as const,
  video: (id: number, lineKey = activeLineBase, spaceId = activeSpaceId, sourceEpoch = activeSourceEpoch) =>
    ["video", spaceId, sourceEpoch, lineKey, id] as const,
  play: (id: number, ep: number, lineKey = activeLineBase, spaceId = activeSpaceId, sourceEpoch = activeSourceEpoch) =>
    ["play", spaceId, sourceEpoch, lineKey, id, ep] as const,
};

export type FetchQueryOpts = {
  force?: boolean;
  lineKey?: string;
};

/** 推荐流分页缓存获取 */
export async function fetchFeedPage(
  page = 1,
  size = 20,
  opts?: FetchQueryOpts,
): Promise<Paged<VideoCard>> {
  const lineKey = opts?.lineKey || activeLineBase;
  const spaceId = activeSpaceId;
  const sourceEpoch = activeSourceEpoch;
  return queryClient.fetchQuery({
    queryKey: queryKeys.feed(page, size, lineKey, spaceId, sourceEpoch),
    queryFn: () => runScopedQuery(spaceId, sourceEpoch, () => api.feed(page, size)),
    staleTime: opts?.force ? 0 : DEFAULT_STALE_TIME,
  });
}

/** 频道分页缓存获取 */
export async function fetchCategoryPage(
  cate: string,
  page = 1,
  size = 20,
  opts?: FetchQueryOpts,
): Promise<Paged<VideoCard>> {
  const lineKey = opts?.lineKey || activeLineBase;
  const spaceId = activeSpaceId;
  const sourceEpoch = activeSourceEpoch;
  return queryClient.fetchQuery({
    queryKey: queryKeys.category(cate, page, size, lineKey, spaceId, sourceEpoch),
    queryFn: () => runScopedQuery(spaceId, sourceEpoch, () => api.category(cate, page, size)),
    staleTime: opts?.force ? 0 : DEFAULT_STALE_TIME,
  });
}

/** 搜索分页缓存获取 */
export async function fetchSearchPage(
  q: string,
  page = 1,
  size = 20,
  opts?: FetchQueryOpts,
): Promise<{ keyword: string; items: VideoCard[]; pagination: Paged<VideoCard>["pagination"] }> {
  const lineKey = opts?.lineKey || activeLineBase;
  const spaceId = activeSpaceId;
  const sourceEpoch = activeSourceEpoch;
  return queryClient.fetchQuery({
    queryKey: queryKeys.search(q, page, size, lineKey, spaceId, sourceEpoch),
    queryFn: () => runScopedQuery(spaceId, sourceEpoch, () => api.search(q, page, size)),
    staleTime: opts?.force ? 0 : DEFAULT_STALE_TIME,
  });
}

/** 详情缓存与 SWR 去重获取 */
export async function fetchVideoDetail(id: number, lineKey = activeLineBase): Promise<Detail> {
  const spaceId = activeSpaceId;
  const sourceEpoch = activeSourceEpoch;
  return queryClient.fetchQuery({
    queryKey: queryKeys.video(id, lineKey, spaceId, sourceEpoch),
    queryFn: () => runScopedQuery(spaceId, sourceEpoch, () => api.video(id)),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 播放链接缓存获取 */
export async function fetchPlayInfo(id: number, ep: number, lineKey = activeLineBase): Promise<PlayInfo> {
  const spaceId = activeSpaceId;
  const sourceEpoch = activeSourceEpoch;
  return queryClient.fetchQuery({
    queryKey: queryKeys.play(id, ep, lineKey, spaceId, sourceEpoch),
    queryFn: () => runScopedQuery(spaceId, sourceEpoch, () => api.play(id, ep)),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 预取邻近视频详情 */
export function prefetchVideoDetail(id: number, lineKey = activeLineBase): void {
  const spaceId = activeSpaceId;
  const sourceEpoch = activeSourceEpoch;
  void queryClient.prefetchQuery({
    queryKey: queryKeys.video(id, lineKey, spaceId, sourceEpoch),
    queryFn: () => runScopedQuery(spaceId, sourceEpoch, () => api.video(id)),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 吃瓜帖子缓存获取 */
export async function fetchPostDetail(id: number, lineKey = activeLineBase): Promise<Post> {
  const spaceId = activeSpaceId;
  const sourceEpoch = activeSourceEpoch;
  return queryClient.fetchQuery({
    queryKey: queryKeys.post(id, lineKey, spaceId, sourceEpoch),
    queryFn: () => runScopedQuery(spaceId, sourceEpoch, () => api.post(id)),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 预取帖子详情 */
export function prefetchPostDetail(id: number, lineKey = activeLineBase): void {
  const spaceId = activeSpaceId;
  const sourceEpoch = activeSourceEpoch;
  void queryClient.prefetchQuery({
    queryKey: queryKeys.post(id, lineKey, spaceId, sourceEpoch),
    queryFn: () => runScopedQuery(spaceId, sourceEpoch, () => api.post(id)),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 排行榜数据缓存 */
export async function fetchRanks(kind: "hot" | "recommend" | "potential", lineKey = activeLineBase): Promise<RankItem[]> {
  const spaceId = activeSpaceId;
  const sourceEpoch = activeSourceEpoch;
  return queryClient.fetchQuery({
    queryKey: queryKeys.rank(kind, lineKey, spaceId, sourceEpoch),
    queryFn: () => runScopedQuery(spaceId, sourceEpoch, async () => (await api.rank(kind)).items),
    staleTime: 3 * 60 * 1000,
  });
}
