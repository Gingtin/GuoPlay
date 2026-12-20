import { z } from "zod";
import type {
  Detail,
  Episode,
  Paged,
  PlayInfo,
  Post,
  RankItem,
  VideoCard,
} from "./types";

/**
 * 健壮的数值强制转换解析器
 * 防止后端返回 undefined/null/空字符串/NaN 时导致整个数据校验崩溃
 */
export const safeNumber = (defaultVal = 0) =>
  z.preprocess((val) => {
    if (val === null || val === undefined || val === "") return defaultVal;
    const num = Number(val);
    return Number.isFinite(num) ? num : defaultVal;
  }, z.number().default(defaultVal));

export const safeOptionalNumber = () =>
  z.preprocess((val) => {
    if (val === null || val === undefined || val === "") return undefined;
    const num = Number(val);
    return Number.isFinite(num) ? num : undefined;
  }, z.number().optional());

const safeString = (defaultVal = "") =>
  z.preprocess((val) => (typeof val === "string" ? val : defaultVal), z.string().default(defaultVal));

const safeOptionalString = () =>
  z.preprocess((val) => (typeof val === "string" ? val : undefined), z.string().optional());

const safeBoolean = (defaultVal = false) =>
  z.preprocess((val) => {
    if (typeof val === "boolean") return val;
    if (val === 1 || val === "1" || val === "true") return true;
    if (val === 0 || val === "0" || val === "false" || val === null || val === undefined || val === "") return false;
    return defaultVal;
  }, z.boolean().default(defaultVal));

const safeStringArray = () =>
  z.preprocess((val) => {
    if (!Array.isArray(val)) return [];
    const out: string[] = [];
    for (const item of val) {
      if (typeof item === "string") {
        const s = item.trim();
        if (s) out.push(s);
      } else if (item && typeof item === "object" && "name" in item && typeof (item as { name: unknown }).name === "string") {
        const s = (item as { name: string }).name.trim();
        if (s) out.push(s);
      }
    }
    return out;
  }, z.array(z.string()).catch([]));

function parseResilientArray<T>(raw: unknown, schema: z.ZodType<T>): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const item of raw) {
    const res = schema.safeParse(item);
    if (res.success) out.push(res.data);
  }
  return out;
}

function normalizeCardAliases(raw: unknown): unknown {
  const r = asRecord(raw);
  if (!r) return raw;
  return {
    ...r,
    id: r.id ?? r.vod_id ?? r.video_id,
    title: r.title ?? r.vod_name ?? r.name,
    cover: r.cover ?? r.vod_pic ?? r.pic ?? r.poster,
    description: r.description ?? r.vod_content ?? r.desc,
  };
}

function normalizePagedRaw(data: unknown): { items: unknown[]; pagination: unknown } {
  if (Array.isArray(data)) {
    return { items: data, pagination: { page: 1, pages: 1, size: data.length || 20, total: data.length } };
  }
  const r = asRecord(data);
  if (!r) return { items: [], pagination: undefined };
  const items = Array.isArray(r.items)
    ? r.items
    : Array.isArray(r.list)
      ? r.list
      : Array.isArray(r.records)
        ? r.records
        : [];
  return { items, pagination: r.pagination };
}

function normalizePlayAliases(raw: unknown): unknown {
  const r = asRecord(raw);
  if (!r) return raw;
  const streams = asRecord(r.streams);
  const pickUrl = (...vals: unknown[]) => vals.find((v) => typeof v === "string" && v.trim().length > 0);
  const mainUrl = pickUrl(r.video_url, streams?.main, r.play_url, r.hls_url, r.url, r.src, streams?.preview);
  return {
    ...r,
    video_url: typeof mainUrl === "string" ? mainUrl.trim() : "",
    video_url_hevc: (() => {
      const h = pickUrl(r.video_url_hevc, streams?.hevc);
      return typeof h === "string" ? h.trim() : undefined;
    })(),
  };
}

export const authorSchema = z.object({
  id: safeNumber(0),
  name: safeString(""),
  avatar: safeOptionalString(),
  followers: safeOptionalNumber(),
});

export const paginationSchema = z.object({
  page: safeNumber(1),
  pages: safeNumber(1),
  size: safeNumber(20),
  total: safeNumber(0),
});

export const videoCardSchema = z.object({
  id: safeNumber(0),
  title: safeString(""),
  cover: safeString(""),
  description: safeOptionalString(),
  tags: safeStringArray(),
  score: safeNumber(0),
  episode_count: safeNumber(0),
  total_episodes: safeNumber(0),
  duration: safeOptionalString(),
  hot: safeNumber(0),
  like_count: safeNumber(0),
  collect_count: safeNumber(0),
  comment_count: safeNumber(0),
  is_finished: safeBoolean(false),
  is_original: safeNumber(0),
  created_at: safeOptionalString(),
  last_ep_at: safeOptionalNumber(),
  new_at: safeOptionalNumber(),
  author: z.preprocess((v) => (v === null ? undefined : v), authorSchema.optional()),
});

export const pagedVideoCardsSchema = z.object({
  items: z.array(videoCardSchema).catch([]),
  pagination: paginationSchema.default({ page: 1, pages: 1, size: 20, total: 0 }),
});

export const episodeSchema = z.object({
  ep_num: safeNumber(1),
  title: safeString(""),
  duration: safeNumber(0),
  status: safeNumber(1),
});

export const detailSchema = z.object({
  id: safeNumber(0),
  title: safeString(""),
  description: safeString(""),
  cover: safeString(""),
  tags: safeStringArray(),
  tag_links: z.preprocess((v) => (Array.isArray(v) ? v : undefined), z.array(z.object({ name: safeString(""), url: safeString("") })).optional()),
  score: safeNumber(0),
  episode_count: safeNumber(0),
  total_episodes: safeNumber(0),
  episodes: z.preprocess((v) => parseResilientArray(v, episodeSchema), z.array(episodeSchema).catch([])),
  counts: z.preprocess(
    (v) => (asRecord(v) ? v : { collect: 0, comment: 0, hot: 0, like: 0 }),
    z.object({
      collect: safeNumber(0),
      comment: safeNumber(0),
      hot: safeNumber(0),
      like: safeNumber(0),
    }),
  ),
  author: z.preprocess(
    (v) => (asRecord(v) ? v : { id: 0, name: "" }),
    authorSchema.extend({
      is_following: z.preprocess((v) => (typeof v === "boolean" ? v : undefined), z.boolean().optional()),
      following: safeOptionalNumber(),
      like_count: safeOptionalNumber(),
    }),
  ),
  interaction: z.preprocess(
    (v) => (asRecord(v) ? v : undefined),
    z.object({
      collected: safeBoolean(false),
      liked: safeBoolean(false),
      liked_ep: safeOptionalNumber(),
    }).optional(),
  ),
  video_url: safeOptionalString(),
  video_url_hevc: safeOptionalString(),
  is_finished: safeBoolean(false),
  is_original: safeNumber(0),
  video_type: safeOptionalNumber(),
  duration: safeOptionalNumber(),
  created_at: safeOptionalString(),
});

export const playInfoSchema = z.object({
  id: safeNumber(0),
  ep_num: safeNumber(1),
  duration: safeNumber(0),
  title: safeString(""),
  video_url: safeString(""),
  video_url_hevc: safeOptionalString(),
  streams: z.preprocess(
    (v) => (asRecord(v) ? v : undefined),
    z.object({
      main: safeOptionalString(),
      hevc: safeOptionalString(),
      preview: safeOptionalString(),
    }).optional(),
  ),
});

export const rankItemSchema = z.object({
  rank: safeNumber(0),
  video_id: safeNumber(0),
  title: safeString(""),
  cover: safeString(""),
  tags: safeStringArray(),
  score: safeNumber(0),
  cate_name: safeString(""),
  episode_count: safeNumber(0),
  is_finished: safeBoolean(false),
  metric_label: safeString(""),
  metric_value: safeNumber(0),
  metrics: z.preprocess(
    (v) => (asRecord(v) ? v : { collect: 0, comment: 0, like: 0, play: 0 }),
    z.object({
      collect: safeNumber(0),
      comment: safeNumber(0),
      like: safeNumber(0),
      play: safeNumber(0),
    }),
  ),
});

export const postSchema = z.object({
  id: safeNumber(0),
  title: safeString(""),
  desc: safeOptionalString(),
  content: safeOptionalString(),
  cover: safeString(""),
  tags: safeStringArray(),
  hot: safeNumber(0),
  video_url: safeOptionalString(),
  video_id: safeOptionalNumber(),
  author: z.preprocess(
    (v) => (asRecord(v) ? v : undefined),
    z.object({
      id: safeNumber(0),
      name: safeString(""),
      avatar: safeOptionalString(),
      is_following: z.preprocess((v) => (typeof v === "boolean" ? v : undefined), z.boolean().optional()),
    }).optional(),
  ),
  counts: z.preprocess(
    (v) => (asRecord(v) ? v : undefined),
    z.object({
      like: safeNumber(0),
      comment: safeNumber(0),
      collect: safeNumber(0),
      share: safeOptionalNumber(),
      hot: safeOptionalNumber(),
    }).optional(),
  ),
  created_at: safeOptionalString(),
  publish_time: safeOptionalString(),
}).transform((p) => ({
  ...p,
  hot: p.hot > 0 ? p.hot : (p.counts?.hot ?? 0),
}));

export const pagedPostsSchema = z.object({
  items: z.array(postSchema).catch([]),
  pagination: paginationSchema.default({ page: 1, pages: 1, size: 20, total: 0 }),
});

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asOptStr(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asNum(v: unknown, fallback = 0): number {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function asOptNum(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function asStrArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** 边界校验与清洗助手函数（安全兜底防崩溃） */
export function sanitizeVideoCards(data: unknown): Paged<VideoCard> {
  const { items, pagination } = normalizePagedRaw(data);
  const parsedItems = parseResilientArray(items.map(normalizeCardAliases), videoCardSchema) as VideoCard[];
  const pag = paginationSchema.safeParse(asRecord(pagination) ? pagination : {});
  return {
    items: parsedItems,
    pagination: pag.success ? pag.data : { page: 1, pages: 1, size: 20, total: parsedItems.length },
  };
}

export function sanitizeDetail(data: unknown): Detail {
  const normalized = normalizeCardAliases(data);
  const parsed = detailSchema.safeParse(normalized);
  if (parsed.success) return parsed.data as Detail;
  console.warn("sanitizeDetail parse fallback:", parsed.error, data);
  const d = asRecord(data);
  const authorRaw = asRecord(d?.author);
  const countsRaw = asRecord(d?.counts);
  const interRaw = asRecord(d?.interaction);
  const episodesRaw = Array.isArray(d?.episodes) ? d.episodes : [];
  const episodes = episodesRaw
    .map((item) => {
      const r = asRecord(item);
      if (!r) return null;
      return {
        ep_num: asNum(r.ep_num, 1),
        title: asStr(r.title, ""),
        duration: asNum(r.duration, 0),
        status: asNum(r.status, 1),
      };
    })
    .filter((x): x is Episode => x !== null);
  const tagLinksRaw = Array.isArray(d?.tag_links) ? d.tag_links : undefined;
  const tagLinks = tagLinksRaw
    ?.map((item) => {
      const r = asRecord(item);
      return r && typeof r.name === "string" && typeof r.url === "string"
        ? { name: r.name, url: r.url }
        : null;
    })
    .filter((x): x is { name: string; url: string } => x !== null);

  return {
    id: asNum(d?.id, 0),
    title: asStr(d?.title, ""),
    description: asStr(d?.description, ""),
    cover: asStr(d?.cover, ""),
    tags: asStrArray(d?.tags),
    tag_links: tagLinks,
    score: asNum(d?.score, 0),
    episode_count: asNum(d?.episode_count, episodes.length),
    total_episodes: asNum(d?.total_episodes, episodes.length),
    episodes,
    counts: {
      collect: asNum(countsRaw?.collect, 0),
      comment: asNum(countsRaw?.comment, 0),
      hot: asNum(countsRaw?.hot, 0),
      like: asNum(countsRaw?.like, 0),
    },
    author: {
      id: asNum(authorRaw?.id, 0),
      name: asStr(authorRaw?.name, ""),
      avatar: asOptStr(authorRaw?.avatar),
      followers: asOptNum(authorRaw?.followers),
      is_following: typeof authorRaw?.is_following === "boolean" ? authorRaw.is_following : undefined,
      following: asOptNum(authorRaw?.following),
      like_count: asOptNum(authorRaw?.like_count),
    },
    interaction: interRaw
      ? {
          collected: interRaw.collected === true,
          liked: interRaw.liked === true,
          liked_ep: asOptNum(interRaw.liked_ep),
        }
      : undefined,
    video_url: asOptStr(d?.video_url),
    video_url_hevc: asOptStr(d?.video_url_hevc),
    is_finished: d?.is_finished === true,
    is_original: asNum(d?.is_original, 0),
    video_type: asOptNum(d?.video_type),
    duration: asOptNum(d?.duration),
    created_at: asOptStr(d?.created_at),
  };
}

export function sanitizePost(data: unknown): Post {
  const parsed = postSchema.safeParse(data);
  if (parsed.success) return parsed.data as Post;
  console.warn("sanitizePost parse fallback:", parsed.error, data);
  const d = asRecord(data);
  const authorRaw = asRecord(d?.author);
  const countsRaw = asRecord(d?.counts);
  const rawHot = asNum(d?.hot, 0);
  const countsHot = asOptNum(countsRaw?.hot);
  return {
    id: asNum(d?.id, 0),
    title: asStr(d?.title, ""),
    desc: asOptStr(d?.desc),
    content: asOptStr(d?.content),
    cover: asStr(d?.cover, ""),
    tags: asStrArray(d?.tags),
    hot: rawHot > 0 ? rawHot : (countsHot ?? 0),
    video_url: asOptStr(d?.video_url),
    video_id: asOptNum(d?.video_id),
    author: authorRaw
      ? {
          id: asNum(authorRaw.id, 0),
          name: asStr(authorRaw.name, ""),
          avatar: asOptStr(authorRaw.avatar),
          is_following: typeof authorRaw.is_following === "boolean" ? authorRaw.is_following : undefined,
        }
      : undefined,
    counts: countsRaw
      ? {
          like: asNum(countsRaw.like, 0),
          comment: asNum(countsRaw.comment, 0),
          collect: asNum(countsRaw.collect, 0),
          share: asOptNum(countsRaw.share),
          hot: asOptNum(countsRaw.hot),
        }
      : undefined,
    created_at: asOptStr(d?.created_at),
    publish_time: asOptStr(d?.publish_time),
  };
}

export function sanitizePlayInfo(data: unknown): PlayInfo {
  const normalized = normalizePlayAliases(data);
  const parsed = playInfoSchema.safeParse(normalized);
  if (parsed.success) return parsed.data as PlayInfo;
  console.warn("sanitizePlayInfo parse fallback:", parsed.error, data);
  const d = asRecord(normalized);
  if (d) {
    const streamsRaw = asRecord(d.streams);
    return {
      id: asNum(d.id, 0),
      ep_num: asNum(d.ep_num, 1),
      duration: asNum(d.duration, 0),
      title: asStr(d.title),
      video_url: asStr(d.video_url),
      video_url_hevc: asOptStr(d.video_url_hevc),
      streams: streamsRaw
        ? {
            main: asOptStr(streamsRaw.main),
            hevc: asOptStr(streamsRaw.hevc),
            preview: asOptStr(streamsRaw.preview),
          }
        : undefined,
    };
  }
  return { id: 0, ep_num: 1, duration: 0, title: "", video_url: "" };
}

export function sanitizeRankItems(data: unknown): RankItem[] {
  const list = Array.isArray(data) ? data : normalizePagedRaw(data).items;
  return parseResilientArray(
    list.map((raw) => {
      const r = asRecord(raw);
      if (!r) return raw;
      return {
        ...r,
        video_id: r.video_id ?? r.vod_id ?? r.id,
        title: r.title ?? r.vod_name ?? r.name,
        cover: r.cover ?? r.vod_pic ?? r.pic ?? r.poster,
      };
    }),
    rankItemSchema,
  ) as RankItem[];
}

const MAX_POST_HOT_CACHE = 500;
const postHotCache = new Map<string, number>();

/** 记住列表页中的吃瓜帖子热度，供详情接口缺省 `hot` 时兜底展示（按空间+线路隔离） */
export function rememberPostHot(lineKey: string, id: number, hot?: number, spaceId = "default"): void {
  if (!id || !hot || hot <= 0) return;
  const key = `${spaceId || "default"}:${lineKey || "default"}:${id}`;
  if (postHotCache.has(key)) postHotCache.delete(key);
  postHotCache.set(key, hot);
  if (postHotCache.size > MAX_POST_HOT_CACHE) {
    const oldest = postHotCache.keys().next().value;
    if (oldest !== undefined) postHotCache.delete(oldest);
  }
}

/** 读取列表页缓存的吃瓜帖子热度（按空间+线路隔离） */
export function getRememberedPostHot(lineKey: string, id: number, spaceId = "default"): number | undefined {
  if (!id) return undefined;
  return postHotCache.get(`${spaceId || "default"}:${lineKey || "default"}:${id}`);
}

export function sanitizePosts(data: unknown): Paged<Post> {
  const { items, pagination } = normalizePagedRaw(data);
  const parsedItems = parseResilientArray(items.map(normalizeCardAliases), postSchema) as Post[];
  const pag = paginationSchema.safeParse(asRecord(pagination) ? pagination : {});
  return {
    items: parsedItems,
    pagination: pag.success ? pag.data : { page: 1, pages: 1, size: 20, total: parsedItems.length },
  };
}
