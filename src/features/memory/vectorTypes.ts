import type { Rank } from "../../domain/hybridRanking.ts";
export const localModel = "qwen3-embedding:0.6b";
export const vectorDimension = 1024;
export const threshold = 0.47;
export type VectorAction =
  | "enableSettings"
  | "excludeSettings"
  | "enable"
  | "disable"
  | "rebuild"
  | "cancel"
  | "clear";
export type VectorStatus = {
  enabled: boolean;
  state: "off" | "waiting" | "building" | "ready" | "failed" | "cancelled";
  generation?: string;
  digest?: string;
  done: number;
  total: number;
  cached: number;
  tokens: number;
  message?: string;
  passages: number;
  approved: number;
  settingCount: number;
  settingCharacters: number;
  includeSettings: boolean;
  characters: number;
  bytes: number;
  epoch: number;
};
export type Semantic = {
  mode: "hybrid" | "full";
  generation?: string;
  epoch?: number;
  digest?: string;
  tokens?: number;
  reason?: string;
  elapsedMs: number;
  hits: { id: string; similarity: number }[];
};
export type Trace = Omit<Semantic, "hits"> & {
  ranked: (Rank & { similarity?: number })[];
  added: string[];
  removed: string[];
};
export type VectorPort = {
  includesSettings(project: string): boolean;
  enabled(project: string): boolean;
  status(project: string): VectorStatus;
  change(project: string, action: VectorAction): Promise<VectorStatus>;
  query(project: string, query: string, allowed?: string[]): Promise<Semantic>;
  passages(project: string, keys: string[]): import("./types.ts").Passage[];
  current(project: string, result: Pick<Semantic, "generation" | "epoch" | "digest">): boolean;
};
export function fallback(reason?: string, elapsedMs = 0): Semantic {
  return { mode: "full", hits: [], reason, elapsedMs };
}
export function passageKey(chapter: string, start: number) {
  return "p:" + chapter + ":" + start;
}
export function factKey(id: string) {
  return "f:" + id;
}
export function reasonForRank(rank: Rank, similarity?: number) {
  return [
    rank.ranks.entity && "实体 #" + rank.ranks.entity,
    rank.ranks.text && "全文 #" + rank.ranks.text,
    rank.ranks.semantic && "语义 #" + rank.ranks.semantic + " · 相似度 " + similarity?.toFixed(3),
  ]
    .filter(Boolean)
    .join(" / ");
}
