import { useState, useRef, useEffect } from "react";
import { api, request } from "./gateway";
import {
  searchResponse,
  engine,
  type EngineName,
  type SearchResponse,
  type WebSelection,
} from "../../shared/webSearch";

function keywords(text: string) {
  if (!Intl.Segmenter) return "";
  const words = new Intl.Segmenter("zh", { granularity: "word" }).segment(text.trim().slice(0, 500));
  const unique = new Set<string>();
  for (const { segment, isWordLike } of words) {
    if (
      !isWordLike ||
      segment.length < 2 ||
      /^(?:什么|怎么|哪些|帮我|请问|查询|可以|资料|关于|一下|想要|联网|搜索|查找|如何|根据|故事|请你|一个|有没有)$/.test(
        segment,
      )
    )
      continue;
    unique.add(segment);
    if (unique.size >= 7) break;
  }
  return [...unique].join(" ").slice(0, 120);
}

type Search = {
  thread: string;
  provider: EngineName;
  query: string;
  loading?: boolean;
  result?: SearchResponse;
  indices: number[];
  error?: string;
};

function preferred() {
  try {
    return engine.parse(localStorage.getItem("workbench-search-provider"));
  } catch {
    return "openalex" as const;
  }
}

export function useWebSearch(thread?: string, project?: string) {
  const [state, setState] = useState<Search>();
  const pending = useRef<AbortController | undefined>(undefined);
  if (state && state.thread !== thread) setState(undefined);
  const current = state?.thread === thread ? state : undefined;
  const ticket = current?.result?.ticket;
  useEffect(
    () => () => {
      pending.current?.abort();
    },
    [thread],
  );
  useEffect(
    () => () => {
      if (ticket) void api("/v1/search/results/" + ticket, "DELETE").catch(() => {});
    },
    [ticket],
  );

  const cancel = () => {
    pending.current?.abort();
    pending.current = undefined;
    setState((s) => (s?.loading ? { ...s, loading: false } : s));
  };
  const disable = () => {
    cancel();
    setState(undefined);
  };
  const enable = (input: string) => {
    if (thread) setState({ thread, provider: preferred(), query: keywords(input), indices: [] });
  };
  const reset = (changes: Partial<Pick<Search, "provider" | "query">> = {}) => {
    cancel();
    if (current)
      setState({
        thread: current.thread,
        provider: current.provider,
        query: current.query,
        indices: [],
        ...changes,
      });
  };
  const selectProvider = (provider: EngineName) => {
    try {
      localStorage.setItem("workbench-search-provider", provider);
    } catch {
      /* optional preference */
    }
    reset({ provider });
  };
  async function find() {
    if (!current || current.loading || pending.current || !current.query.trim()) return;
    const controller = new AbortController();
    pending.current = controller;
    const next: Search = {
      thread: current.thread,
      provider: current.provider,
      query: current.query.trim(),
      indices: [],
    };
    setState({ ...next, loading: true });
    try {
      const response = await request(
        "/v1/search",
        "POST",
        {
          enabled: true,
          thread,
          project,
          provider: next.provider,
          query: next.query,
        },
        undefined,
        true,
        AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
      );
      const result = searchResponse.parse(await response.json());
      if (!controller.signal.aborted) setState({ ...next, result });
    } catch (error) {
      if (!controller.signal.aborted)
        setState({ ...next, error: error instanceof Error ? error.message : "搜索失败，请再试一次。" });
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }
  function toggle(index: number) {
    if (!current?.result?.results[index]) return;
    const prev = current.indices;
    const indices = prev.includes(index)
      ? prev.filter((i) => i !== index)
      : [...prev, index].sort((a, b) => a - b);
    if (indices.length <= 5) setState({ ...current, indices });
  }
  const selection: WebSelection | undefined =
    current?.indices.length && ticket ? { ticket, indices: current.indices } : undefined;
  return {
    current,
    enable,
    disable,
    cancel,
    find,
    selectProvider,
    toggle,
    reset,
    selection,
    suggest: (input: string) => reset({ query: keywords(input) }),
  };
}
