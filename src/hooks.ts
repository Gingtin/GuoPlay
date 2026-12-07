import { useCallback, useEffect, useRef, useState } from "react";

/** 极简异步加载 hook：返回数据、加载态、错误与手动重载（带请求序号防并发串台）。 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const reqSeqRef = useRef(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const run = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fnRef.current();
      if (alive.current && seq === reqSeqRef.current) setData(res);
    } catch (e) {
      if (alive.current && seq === reqSeqRef.current) setError((e as Error).message || "加载失败");
    } finally {
      if (alive.current && seq === reqSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void run();
    return () => {
      alive.current = false;
      reqSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { data, loading, error, reload: run, setData };
}

/** 分页列表：滚动到底自动加载下一页（带请求序号与重置 epoch，避免 page===0 时重置死锁）。 */
export function usePaged<T>(fetcher: (page: number) => Promise<{ items: T[]; pagination?: { pages: number } }>, deps: unknown[] = []) {
  const [items, setItems] = useState<T[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetEpoch, setResetEpoch] = useState(0);
  const alive = useRef(true);
  const busy = useRef(false);
  const reqSeqRef = useRef(0);
  const pageRef = useRef(0);
  const pagesRef = useRef(1);
  const didMountRef = useRef(false);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const loadMore = useCallback(async (forcePage?: number) => {
    const target = forcePage ?? (pageRef.current + 1);
    if (busy.current || (forcePage === undefined && pageRef.current >= pagesRef.current && pageRef.current > 0)) return;
    const seq = ++reqSeqRef.current;
    busy.current = true;
    setLoading(true);
    setError(null);
    try {
      const res = await fetcherRef.current(target);
      if (!alive.current || seq !== reqSeqRef.current) return;
      const nextPages = res.pagination?.pages || target;
      pageRef.current = target;
      pagesRef.current = nextPages;
      setItems((prev) => {
        const base = target === 1 ? [] : prev;
        const seen = new Set(base.map((x) => (x as { id: number }).id));
        return [...base, ...(res.items || []).filter((x) => !seen.has((x as { id: number }).id))];
      });
      setPage(target);
      setPages(nextPages);
      setError(null);
    } catch (e) {
      if (alive.current && seq === reqSeqRef.current) {
        setError((e as Error).message || "加载失败");
      }
    } finally {
      if (seq === reqSeqRef.current) {
        busy.current = false;
        if (alive.current) setLoading(false);
      }
    }
  }, []);

  const reset = useCallback(() => {
    reqSeqRef.current += 1;
    busy.current = false;
    pageRef.current = 0;
    pagesRef.current = 1;
    setItems([]);
    setPage(0);
    setPages(1);
    setLoading(false);
    setError(null);
    setResetEpoch((n) => n + 1);
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      reqSeqRef.current += 1;
      busy.current = false;
    };
  }, []);

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    void loadMore(1);
  }, [resetEpoch, loadMore]);

  return { items, loading, error, loadMore: () => loadMore(), hasMore: page < pages, reset };
}