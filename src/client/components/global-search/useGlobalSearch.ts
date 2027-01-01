/**
 * Data orchestration hook for the shell-level global search palette.
 *
 * - Preloads `/projects`, `/bots` (active only) and `/functions` once per open.
 * - Debounces the query 200 ms, then asks `/search` and `/library/search` in parallel.
 * - Every request carries an AbortController signal; stale responses are dropped by a
 *   sequence guard so a slow older request can never overwrite newer results.
 * - `open === false` performs zero requests.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchSuperfish,
  type FunctionBriefDto,
  type FunctionDetailDto,
  type SearchHitDto,
  type SearchResponseDto,
} from "../../api.ts";
import {
  buildGlobalSearchGroups,
  flattenGlobalSearchGroups,
  matchFunctions,
  type BotSearchRow,
  type GlobalSearchEntry,
  type GlobalSearchGroup,
  type ProjectMatch,
  type ProjectSearchRow,
} from "./searchData.ts";

export type FunctionBotResolution =
  | { readonly ok: true; readonly botId: string | null }
  | { readonly ok: false; readonly message: string };

export interface UseGlobalSearchOptions {
  readonly corpusFallback: boolean;
}

export interface UseGlobalSearchResult {
  readonly query: string;
  readonly setQuery: (next: string) => void;
  readonly groups: readonly GlobalSearchGroup[];
  readonly flatEntries: readonly GlobalSearchEntry[];
  readonly projectCount: number;
  readonly botCount: number;
  readonly functionCount: number;
  readonly searching: boolean;
  readonly preloading: boolean;
  readonly errorText: string | null;
  readonly retry: () => void;
  /** Dismiss the floating error card without discarding the current query/results. */
  readonly clearError: () => void;
  readonly resolveFunctionBot: (functionId: string) => Promise<FunctionBotResolution>;
}

const SEARCH_DEBOUNCE_MS = 200;
const SEARCH_LIMIT = 20;
const FUNCTION_PREFETCH_LIMIT = 5;

export function useGlobalSearch(
  open: boolean,
  options: UseGlobalSearchOptions,
): UseGlobalSearchResult {
  const corpusFallback = options.corpusFallback;
  const [query, setQueryState] = useState("");
  const [projects, setProjects] = useState<readonly ProjectSearchRow[]>([]);
  const [bots, setBots] = useState<readonly BotSearchRow[]>([]);
  const [functions, setFunctions] = useState<readonly FunctionBriefDto[]>([]);
  const [hits, setHits] = useState<readonly SearchHitDto[]>([]);
  const [serverQuery, setServerQuery] = useState<string | null>(null);
  const [libraryHits, setLibraryHits] = useState<readonly ProjectMatch[]>([]);
  const [preloadLoading, setPreloadLoading] = useState(false);
  const [preloadError, setPreloadError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [preloadNonce, setPreloadNonce] = useState(0);
  const [searchNonce, setSearchNonce] = useState(0);

  const preloadSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const botIdCacheRef = useRef(new Map<string, string | null>());
  const botIdInflightRef = useRef(new Map<string, Promise<FunctionBotResolution>>());

  // Reset everything whenever the dialog opens or closes, and abort leftover detail calls.
  useEffect(() => {
    preloadSeqRef.current += 1;
    searchSeqRef.current += 1;
    detailAbortRef.current?.abort();
    detailAbortRef.current = open ? new AbortController() : null;
    botIdCacheRef.current.clear();
    botIdInflightRef.current.clear();
    setQueryState("");
    setProjects([]);
    setBots([]);
    setFunctions([]);
    setHits([]);
    setServerQuery(null);
    setLibraryHits([]);
    setPreloadLoading(false);
    setPreloadError(null);
    setSearching(false);
    setServerError(null);
  }, [open]);

  // Preload the lightweight lists that the federated `/search` endpoint does not cover.
  useEffect(() => {
    if (!open) return undefined;
    const seq = ++preloadSeqRef.current;
    const controller = new AbortController();
    setPreloadLoading(true);
    setPreloadError(null);
    void Promise.all([
      fetchSuperfish<readonly ProjectSearchRow[]>("/projects", { signal: controller.signal }),
      fetchSuperfish<readonly BotSearchRow[]>("/bots", { signal: controller.signal }),
      fetchSuperfish<readonly FunctionBriefDto[]>("/functions", { signal: controller.signal }),
    ]).then(([projectsRes, botsRes, functionsRes]) => {
      if (seq !== preloadSeqRef.current || controller.signal.aborted) return;
      setPreloadLoading(false);
      const errors: string[] = [];
      if (projectsRes.ok && Array.isArray(projectsRes.data)) {
        setProjects(projectsRes.data.filter((project) => project && project.status !== "archived"));
      } else {
        errors.push(`现场列表读取失败：${projectsRes.ok ? "返回格式异常" : projectsRes.message}`);
      }
      if (botsRes.ok && Array.isArray(botsRes.data)) {
        setBots(botsRes.data.filter((bot) => bot && bot.status === "active"));
      } else {
        errors.push(`伙伴列表读取失败：${botsRes.ok ? "返回格式异常" : botsRes.message}`);
      }
      if (functionsRes.ok && Array.isArray(functionsRes.data)) {
        setFunctions(functionsRes.data);
      } else {
        errors.push(`职能列表读取失败：${functionsRes.ok ? "返回格式异常" : functionsRes.message}`);
      }
      setPreloadError(errors.length > 0 ? errors.join(" · ") : null);
    }).catch((err: unknown) => {
      if (seq !== preloadSeqRef.current || controller.signal.aborted) return;
      setPreloadLoading(false);
      setPreloadError(`列表读取失败：${err instanceof Error ? err.message : String(err)}`);
    });
    return () => {
      controller.abort();
    };
  }, [open, preloadNonce]);

  // Debounced federated search + library search with abort + stale-response protection.
  useEffect(() => {
    const trimmed = query.trim();
    if (!open || !trimmed) {
      searchSeqRef.current += 1;
      setSearching(false);
      setServerError(null);
      setHits([]);
      setServerQuery(null);
      setLibraryHits([]);
      return undefined;
    }
    const seq = ++searchSeqRef.current;
    const controller = new AbortController();
    setSearching(true);
    setServerError(null);
    setHits([]);
    setServerQuery(null);
    setLibraryHits([]);
    const encoded = encodeURIComponent(trimmed);
    const timer = setTimeout(() => {
      if (seq !== searchSeqRef.current || controller.signal.aborted) return;
      void Promise.all([
        fetchSuperfish<SearchResponseDto>(
          `/search?q=${encoded}&includeCorpus=1&limit=${SEARCH_LIMIT}`,
          { signal: controller.signal },
        ),
        fetchSuperfish<readonly ProjectMatch[]>(
          `/library/search?q=${encoded}`,
          { signal: controller.signal },
        ),
      ]).then(([searchRes, libraryRes]) => {
        if (seq !== searchSeqRef.current || controller.signal.aborted) return;
        setSearching(false);
        const errors: string[] = [];
        if (searchRes.ok && searchRes.data && Array.isArray(searchRes.data.hits)) {
          setHits(searchRes.data.hits);
          setServerQuery(trimmed);
        } else {
          setHits([]);
          setServerQuery(null);
          errors.push(`搜索失败：${searchRes.ok ? "返回格式异常" : searchRes.message}`);
        }
        if (libraryRes.ok && Array.isArray(libraryRes.data)) {
          setLibraryHits(libraryRes.data);
        } else {
          setLibraryHits([]);
          errors.push(`项目资料搜索失败：${libraryRes.ok ? "返回格式异常" : libraryRes.message}`);
        }
        setServerError(errors.length > 0 ? errors.join(" · ") : null);
      }).catch((err: unknown) => {
        if (seq !== searchSeqRef.current || controller.signal.aborted) return;
        setSearching(false);
        setHits([]);
        setServerQuery(null);
        setLibraryHits([]);
        setServerError(`搜索失败：${err instanceof Error ? err.message : String(err)}`);
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, searchNonce]);

  const resolveFunctionBot = useCallback(async (functionId: string): Promise<FunctionBotResolution> => {
    if (botIdCacheRef.current.has(functionId)) {
      return { ok: true, botId: botIdCacheRef.current.get(functionId) ?? null };
    }
    const existing = botIdInflightRef.current.get(functionId);
    if (existing) return existing;
    const run = (async (): Promise<FunctionBotResolution> => {
      try {
        const controller = detailAbortRef.current ?? new AbortController();
        const res = await fetchSuperfish<FunctionDetailDto>(
          `/functions/${encodeURIComponent(functionId)}`,
          { signal: controller.signal },
        );
        if (!res.ok) {
          return { ok: false, message: res.code === "ABORTED" ? "请求已取消" : res.message || "读取职能详情失败" };
        }
        const detail = res.data;
        const ownerBotId = typeof detail?.ownerBotId === "string" ? detail.ownerBotId.trim() : "";
        const mountedBotId = Array.isArray(detail?.mountedBots)
          ? detail.mountedBots.find((item) => item && typeof item.botId === "string" && item.botId.trim() !== "")?.botId.trim() ?? ""
          : "";
        const botId = ownerBotId || mountedBotId || null;
        botIdCacheRef.current.set(functionId, botId);
        return { ok: true, botId };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      } finally {
        botIdInflightRef.current.delete(functionId);
      }
    })();
    botIdInflightRef.current.set(functionId, run);
    return run;
  }, []);

  // Warm detail lookups for the first matched functions so a click can jump immediately.
  useEffect(() => {
    if (!open) return;
    const matched = matchFunctions(functions, query).slice(0, FUNCTION_PREFETCH_LIMIT);
    for (const fn of matched) {
      const id = typeof fn.functionId === "string" ? fn.functionId.trim() : "";
      if (!id) continue;
      if (botIdCacheRef.current.has(id)) continue;
      if (botIdInflightRef.current.has(id)) continue;
      void resolveFunctionBot(id);
    }
  }, [open, query, functions, resolveFunctionBot]);

  const groups = useMemo(
    () => buildGlobalSearchGroups(query, {
      projects,
      bots,
      functions,
      hits,
      hitsQuery: serverQuery,
      libraryHits,
      corpusFallback,
    }),
    [query, projects, bots, functions, hits, serverQuery, libraryHits, corpusFallback],
  );

  const flatEntries = useMemo(() => flattenGlobalSearchGroups(groups), [groups]);

  const retry = useCallback(() => {
    setPreloadNonce((n) => n + 1);
    setSearchNonce((n) => n + 1);
  }, []);

  const clearError = useCallback(() => {
    setPreloadError(null);
    setServerError(null);
  }, []);

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
  }, []);

  const errorText = [preloadError, serverError].filter(Boolean).join(" · ") || null;

  return {
    query,
    setQuery,
    groups,
    flatEntries,
    projectCount: projects.length,
    botCount: bots.length,
    functionCount: functions.length,
    searching,
    preloading: preloadLoading,
    errorText,
    retry,
    clearError,
    resolveFunctionBot,
  };
}
