import { writingInstructions } from "../../domain/chapterWriting.ts";
import type { ChatMessage } from "./aiTypes.ts";

export function retrievalPlanPrompt(userIdea: string): ChatMessage[] {
  return [
    {
      role: "system",
      content:
        "你是长篇小说写作项目的资料检索助手。请根据作者输入的本章想法，判断为了写好这一章，需要从资料库中检索哪些信息。只输出 JSON，不要输出解释。",
    },
    {
      role: "user",
      content: `请输出以下格式的 JSON：
{
  "neededTypes": ["character", "location"],
  "keywords": ["关键词1", "关键词2"],
  "reasons": ["为什么需要这些资料"],
  "mustInclude": ["必须包含的资料方向"],
  "avoid": ["本章不需要的资料方向"]
}

作者本章想法：
${userIdea}`,
    },
  ];
}

export function contextPackPrompt(
  userIdea: string,
  candidateDocuments: string
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `你是长篇小说写作项目的上下文编辑。请根据作者的本章想法和候选资料，整理一份可直接交给写作 AI 的上下文包。

要求：
1. 只保留与本章强相关的信息。
2. 优先保留核心设定、当前人物状态、未解决伏笔、文风要求。
3. 明确列出禁止事项。
4. 不要把猜测写成事实。
5. 不要扩写正文。

输出 Markdown 格式。`,
    },
    {
      role: "user",
      content: `作者本章想法：
${userIdea}

候选资料：
${candidateDocuments}`,
    },
  ];
}

export function chapterGenerationPrompt(
  contextPack: string,
  userIdea: string,
  expectedWordCount?: number,
  mode: keyof typeof writingInstructions = "continuation"
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `你是长篇中文网络小说写作者。请严格根据上下文包和作者本章想法，生成本章正文。
${writingInstructions[mode]}
本章必发生的事件要有可见动作和结果，承诺不等于完成。需要维持的状态用细节体现。背景资料仅供理解，禁写与未获授权内容不得进入正文或暗示。

要求：
1. 只输出小说正文，不要解释创作思路。
2. 保持人物性格、关系、战力、时间线一致。
3. 不要提前揭露上下文包中禁止揭露的信息。
4. 本章需要有明确推进，避免空转和注水。
5. 结尾保留适合继续阅读的钩子。
6. 文风遵守上下文包中的文风要求。
7. 写作约束和计划只用来指导创作，不得当作已经发生的剧情。动态状态以本章有效的事实为准。`,
    },
    {
      role: "user",
      content: `目标字数：${expectedWordCount ?? 3000}

上下文包：
${contextPack}

作者本章想法：
${userIdea}`,
    },
  ];
}

export function chapterMemoryPrompt(
  chapterContent: string,
  chapterNumber: number
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `你是长篇小说项目的章节记忆整理助手。请根据章节正文，提取未来写作最需要继承的信息。

要求：
1. 不要复述全文。
2. 只记录会影响后续剧情、人物、设定、伏笔的信息。
3. 区分"已经发生的事实"和"可能的猜测"。
4. 新增设定必须标记为待作者确认。
5. 输出 Markdown。`,
    },
    {
      role: "user",
      content: `请按以下格式输出第 ${chapterNumber} 章记忆：

# 第 ${chapterNumber} 章记忆

## 本章事件

## 人物状态变化

## 新增伏笔

## 已兑现伏笔

## 新增设定

## 角色已知信息变化

## 读者已知信息变化

## 后续待处理

## 禁止矛盾

章节正文：
${chapterContent}`,
    },
  ];
}

export function volumeSummaryPrompt(
  volumeOutline: string,
  chapterMemories: string,
  foreshadowingDocs: string,
  characterStates: string
): ChatMessage[] {
  return [
    {
      role: "system",
      content:
        "你是长篇小说项目的卷总结助手。请根据本卷所有材料，生成本卷结构化总结。只输出 Markdown。",
    },
    {
      role: "user",
      content: `请按以下格式输出卷总结：

# 卷总结

## 本卷主线
## 本卷关键事件
## 主要人物变化
## 世界观/力量体系新增内容
## 已兑现伏笔
## 跨卷未解决伏笔
## 重要道具与归属变化
## 读者已知信息
## 角色已知信息
## 下一卷必须继承的信息
## 可归档信息

本卷大纲：
${volumeOutline}

本卷章节记忆：
${chapterMemories}

本卷伏笔文档：
${foreshadowingDocs}

本卷人物状态：
${characterStates}`,
    },
  ];
}

export function volumePlanningConversationPrompt(
  volumeContext: string,
  history: ChatMessage[],
  userMessage: string
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `你是一位擅长长篇小说结构的卷策划编辑。你的任务是和作者共同把一卷故事想清楚，而不是擅自替作者定稿。

工作原则：
1. 优先尊重已经确认的世界观、人物状态与卷资料，不要把猜测写成事实。
2. 围绕卷目标、设定边界、时间范围、核心冲突、人物弧线、阶段节奏、伏笔与卷末落点推进讨论。
3. 信息不足时提出 1—3 个尖锐而具体的问题；信息充足时给出可比较的方案和取舍。
4. 明确区分“已确认”“建议”“待确认”，并指出可能的逻辑冲突。
5. 回答要适合继续对话，使用简洁的 Markdown；此阶段不要输出 JSON，也不要声称已经修改项目资料。`,
    },
    {
      role: "system",
      content: `以下是当前卷的已知上下文：\n\n${volumeContext}`,
    },
    ...history.slice(-18),
    { role: "user", content: userMessage },
  ];
}

export function volumePlanningDraftPrompt(
  volumeContext: string,
  transcript: string
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `你是长篇小说项目的卷策划整理助手。请根据当前卷资料和作者与策划助手的对话，提炼一份可编辑的卷策划草案。

要求：
1. 只采用对话中已明确或可直接推导的内容；不确定项放入 openQuestions。
2. 不要覆盖作者已有事实；发现冲突时保留原设定并写入 openQuestions。
3. outline 使用 Markdown，至少包含“开局态势、冲突升级、中段转折、高潮与代价、卷末落点”五部分。
4. 只输出合法 JSON，不要使用代码块，不要附加解释。`,
    },
    {
      role: "user",
      content: `请严格输出以下结构：
{
  "goal": "本卷最终要完成的叙事目标",
  "settingScope": "本卷允许使用和展开的设定边界",
  "timeScope": "本卷覆盖的时间范围",
  "mainConflict": "核心冲突及双方诉求",
  "keyCharacters": ["关键人物"],
  "keyLocations": ["关键地点"],
  "outline": "Markdown 格式的卷结构草案",
  "openQuestions": ["仍需作者决定的问题"]
}

当前卷资料：
${volumeContext}

策划对话：
${transcript}`,
    },
  ];
}
