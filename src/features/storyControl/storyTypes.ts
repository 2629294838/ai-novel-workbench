export type StoryFactKind =
  | "event"
  | "character_state"
  | "world_rule"
  | "item"
  | "foreshadowing"
  | "knowledge";

export type StoryFactStatus = "proposed" | "confirmed" | "superseded";

/** 已确认事实和待作者确认的事实提案共用同一账本。 */
export type StoryFact = {
  id: string;
  version: number;
  revision: number;
  contentHash: string;
  projectId: string;
  volumeId?: string;
  /** 事实最早在哪个卷、哪章之后才允许成为上下文中的既有事实。 */
  effectiveVolumeNumber: number;
  effectiveChapterNumber: number;
  kind: StoryFactKind;
  subject: string;
  predicate: string;
  value: string;
  knownBy: string[];
  visibility?: "public" | "listed";
  afterChapterId?: string;
  status: StoryFactStatus;
  sourceChapterId?: string;
  sourceContentHash?: string;
  notes?: string;
  needsReview?: boolean;
  createdAt: string;
  updatedAt: string;
};

export const STORY_FACT_KIND_LABELS: Record<StoryFactKind, string> = {
  event: "剧情事件",
  character_state: "人物状态",
  world_rule: "世界规则",
  item: "物品归属",
  foreshadowing: "伏笔状态",
  knowledge: "知情范围",
};

export const STORY_FACT_STATUS_LABELS: Record<StoryFactStatus, string> = {
  proposed: "待确认",
  confirmed: "已确认",
  superseded: "已替代",
};

/**
 * 目标章节只应看见此前已确认的事实；提案、已替代事实和同章/未来事实都必须排除。
 * 保持为纯函数，供上下文构建与自动化测试共用。
 */
export function selectFactsBeforeChapter(
  facts: StoryFact[],
  volumeNumber: number | undefined,
  chapterNumber: number | undefined
): StoryFact[] {
  if (volumeNumber === undefined) return [];
  const cutoffChapter = chapterNumber ?? Number.POSITIVE_INFINITY;
  return facts
    .filter((fact) => fact.status === "confirmed" && !fact.needsReview)
    .filter(
      (fact) =>
        fact.effectiveVolumeNumber < volumeNumber ||
        (fact.effectiveVolumeNumber === volumeNumber &&
          fact.effectiveChapterNumber < cutoffChapter)
    )
    .sort(
      (left, right) =>
        left.effectiveVolumeNumber - right.effectiveVolumeNumber ||
        left.effectiveChapterNumber - right.effectiveChapterNumber ||
        left.updatedAt.localeCompare(right.updatedAt)
    );
}
