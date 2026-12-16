export const stages = { planning: "规划", writing: "正文", review: "审稿", refine: "修稿" } as const;
export type Stage = keyof typeof stages;
export const techniques = [
  "用短句推进动作，把长句留给观察与停顿。",
  "以人物的具体选择代替情绪判断。",
  "对话之间穿插动作，省去重复的说话标签。",
  "感官描写一次只取一个鲜明细节。",
  "转场用空间变化或物件承接。",
  "把叙述限制在视角人物能感知的范围。",
  "让对话保留言外之意，避免复述背景。",
  "场景收尾留下一个可行动的问题。",
  "重大选择后留出短暂的反应段落。",
  "让环境变化表现时间流逝。",
];
