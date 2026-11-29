import { queryClient } from "./queryClient";
import { api } from "./api";
import type { Detail, PlayInfo, Post, RankItem, VideoCard, Paged } from "./types";

let activeLineBase = "default";
let activeSpaceId = "default";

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

export async function clearContentCaches(): Promise<void> {
  const cancelling = queryClient.cancelQueries();
  queryClient.clear();
  await cancelling;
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
    queryClient.removeQueries({ queryKey: [prefix] });
    void queryClient.invalidateQueries({ queryKey: [prefix] });
  }
}

export const queryKeys = {
  feed: (page: number, size = 20, lineKey = activeLineBase, spaceId = activeSpaceId) => ["feed", spaceId, lineKey, page, size] as const,
  category: (cate: string, page: number, size = 20, lineKey = activeLineBase, spaceId = activeSpaceId) => ["category", spaceId, lineKey, cate, page, size] as const,
  rank: (kind: string, lineKey = activeLineBase, spaceId = activeSpaceId) => ["rank", spaceId, lineKey, kind] as const,
  search: (q: string, page: number, size = 20, lineKey = activeLineBase, spaceId = activeSpaceId) => ["search", spaceId, lineKey, q, page, size] as const,
  posts: (page: number, size = 20, lineKey = activeLineBase, spaceId = activeSpaceId) => ["posts", spaceId, lineKey, page, size] as const,
  post: (id: number, lineKey = activeLineBase, spaceId = activeSpaceId) => ["post", spaceId, lineKey, id] as const,
  video: (id: number, lineKey = activeLineBase, spaceId = activeSpaceId) => ["video", spaceId, lineKey, id] as const,
  play: (id: number, ep: number, lineKey = activeLineBase, spaceId = activeSpaceId) => ["play", spaceId, lineKey, id, ep] as const,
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
  return queryClient.fetchQuery({
    queryKey: queryKeys.feed(page, size, lineKey),
    queryFn: () => api.feed(page, size),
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
  return queryClient.fetchQuery({
    queryKey: queryKeys.category(cate, page, size, lineKey),
    queryFn: () => api.category(cate, page, size),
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
  return queryClient.fetchQuery({
    queryKey: queryKeys.search(q, page, size, lineKey),
    queryFn: () => api.search(q, page, size),
    staleTime: opts?.force ? 0 : DEFAULT_STALE_TIME,
  });
}

/** 详情缓存与 SWR 去重获取 */
export async function fetchVideoDetail(id: number, lineKey = activeLineBase): Promise<Detail> {
  return queryClient.fetchQuery({
    queryKey: queryKeys.video(id, lineKey),
    queryFn: () => api.video(id),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 播放链接缓存获取 */
export async function fetchPlayInfo(id: number, ep: number, lineKey = activeLineBase): Promise<PlayInfo> {
  return queryClient.fetchQuery({
    queryKey: queryKeys.play(id, ep, lineKey),
    queryFn: () => api.play(id, ep),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 预取邻近视频详情 */
export function prefetchVideoDetail(id: number, lineKey = activeLineBase): void {
  void queryClient.prefetchQuery({
    queryKey: queryKeys.video(id, lineKey),
    queryFn: () => api.video(id),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 吃瓜帖子缓存获取 */
export async function fetchPostDetail(id: number, lineKey = activeLineBase): Promise<Post> {
  return queryClient.fetchQuery({
    queryKey: queryKeys.post(id, lineKey),
    queryFn: () => api.post(id),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 预取帖子详情 */
export function prefetchPostDetail(id: number, lineKey = activeLineBase): void {
  void queryClient.prefetchQuery({
    queryKey: queryKeys.post(id, lineKey),
    queryFn: () => api.post(id),
    staleTime: DETAIL_STALE_TIME,
  });
}

/** 排行榜数据缓存 */
export async function fetchRanks(kind: "hot" | "recommend" | "potential", lineKey = activeLineBase): Promise<RankItem[]> {
  return queryClient.fetchQuery({
    queryKey: queryKeys.rank(kind, lineKey),
    queryFn: async () => (await api.rank(kind)).items,
    staleTime: 3 * 60 * 1000,
  });
}
