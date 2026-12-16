import { z } from "zod";

export const planExtensions = z.looseObject({
  startState: z.string().optional(),
  endState: z.string().optional(),
  expectedWordCount: z.int().positive().max(1_000_000).optional(),
});

export function forbiddenPhrase(rule: string) {
  return rule
    .trim()
    .replace(/^(?:禁止|不得|不要|不可)?(?:提前)?(?:揭示|透露|公开|揭露|写出|暴露|说出)[：:]?/, "")
    .trim();
}

export function writingBudget(words = 3000, maxTokens = 32000) {
  const recommended = Math.ceil(words * 2) + 512;
  return { words, recommended, output: Math.min(recommended, maxTokens), limited: recommended > maxTokens };
}

export function writingMode(existing: boolean, position: number) {
  if (existing) return "revision";
  return position === 1 ? "opening" : "continuation";
}

export const writingInstructions = {
  opening: "全书开篇。用当下的动作和选择建立视角、处境与冲突。无需复述设定，切勿虚构上章交接。",
  continuation:
    "续章（含跨卷）。从已核准的上章或前卷终态之后推进，承接人物所知与手中物件。不要重演前情，没有获准交接时依开场状态落笔，不编造过渡事实。",
  revision:
    "回改已有章节。只在该章的时间和视角范围内按计划重写，保留获准的前置因果与交接边界。不借用后文知识，不擅自改写其他章节。",
} as const;
