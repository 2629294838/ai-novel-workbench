import { db } from "#workbench-db";
import { z } from "zod";
import { collection, id, rev, line, stamp, current, requireVolume } from "./store.ts";
import { planningTalk } from "./conversation.ts";
import { detachSchedule, schedule } from "./schedule.ts";
import {
  getChapterPlan,
  upsertChapterPlan,
  deleteChapterPlan,
  type ChapterPlanInput,
} from "../workbench/chapterPlanStore.ts";
import { assertVolumeWritable } from "../workbench/volumeStore.ts";
import { generateId } from "../../lib/id.ts";
import { redactor, reading } from "../memory/context.ts";
import { validMemory } from "../../domain/writingRules.ts";

export const fields = z.object({
  title: line.min(1),
  objective: line,
  conflict: line,
  pointOfView: line,
  mustHappen: z.array(line),
  forbiddenReveals: z.array(line).default([]),
  endingHook: line,
  acceptanceCriteria: z.array(line).default([]),
  startState: line.default(""),
  endState: line.default(""),
  expectedWordCount: z.int().min(1).max(1000000).default(3000),
});
export type Fields = z.output<typeof fields>;
export const proposal = fields.extend({ quote: line.default("") });
export type Proposal = z.infer<typeof proposal>;
export const cardSchema = proposal.extend({
  target: id,
  revision: rev,
  paused: z.boolean(),
  basis: id.optional(),
});
export type Card = z.infer<typeof cardSchema>;
export const boardSchema = z.object({
  volume: id,
  version: rev,
  cards: z.array(cardSchema),
  applied: z.array(id),
});
export const boards = collection<z.infer<typeof boardSchema>>("board");
export const scene = z.object({
  goal: line.min(1),
  obstacle: line,
  action: line,
  result: line,
  words: z.int().positive().max(1000000),
  end: line,
});
export const sceneList = z.array(scene).max(30);
export const outlineSchema = z.object({
  target: id,
  basis: id,
  version: rev,
  enabled: z.boolean(),
  items: sceneList,
});
export const outlines = collection<z.infer<typeof outlineSchema>>("scenes");
export function newCard(values: Partial<Fields> = {}): Card {
  return cardSchema.parse({
    title: "未命名章节",
    objective: "",
    conflict: "",
    pointOfView: "",
    mustHappen: [],
    endingHook: "",
    ...values,
    target: generateId(),
    revision: 0,
    paused: false,
  });
}
export async function getPlanning(p: string, v: string) {
  const volume = await requireVolume(p, v);
  const outline = volume.outlineDocumentId ? await db.documents.get(volume.outlineDocumentId) : undefined;
  const chapters = await db.chapters
    .where("projectId")
    .equals(p)
    .filter((c) => c.volumeId === v)
    .sortBy("volumeNumber");
  const saved = await db.chapterPlans
    .where("projectId")
    .equals(p)
    .filter((a) => a.volumeId === v)
    .toArray();
  const future = saved.filter((a) => !chapters.some((c) => c.id === a.chapterId));
  const last = chapters.at(-1);
  const handover = last?.memoryDocumentId ? await db.documents.get(last.memoryDocumentId) : undefined;
  const talk = await planningTalk(p, v);
  const context = {
    volume: volume.title,
    goal: volume.goal,
    outline: outline?.projectId === p && outline.status !== "archived" && !outline.stale ? outline.content : "",
    end: last && validMemory(handover, last) ? handover!.content : (last?.content.slice(-500) ?? ""),
    quotes: talk.items.filter((i) => i.state !== "否决"),
  };
  const basis = stamp([context, volume.revision, outline?.revision, last?.revision, talk]);
  const board = boards.get(p, v) ?? { volume: v, version: 0, cards: [], applied: [] };
  const cards = board.cards.filter(
    (c) =>
      !chapters.some((ch) => ch.id === c.target) && (!c.revision || future.some((a) => a.chapterId === c.target)),
  );
  for (const a of future)
    if (!cards.some((c) => c.target === a.chapterId))
      cards.push({ ...fields.parse(a), target: a.chapterId, quote: "", revision: a.revision, paused: false });
  return {
    board: { ...board, cards },
    context,
    basis,
    session: talk.thread,
    future,
    chapters: chapters.map((c) => ({ id: c.id, title: c.title })),
    scheduled: schedule.list(p).map((s) => s.target),
  };
}
const change = z.discriminatedUnion("type", [
  z.object({ type: z.literal("save"), cards: z.array(cardSchema).max(500) }),
  z.object({ type: z.literal("accept"), targets: z.array(id).min(1), receipt: id, basis: id }),
  z.object({ type: z.literal("delete"), target: id, reassign: id.optional() }),
  z.object({ type: z.literal("reload"), target: id }),
]);
export async function changePlanning(p: string, v: string, version: number, input: z.input<typeof change>) {
  const req = change.parse(input);
  const data = await getPlanning(p, v);
  await assertVolumeWritable(p, v);
  const { board, context, basis, future, chapters } = data;
  if (req.type === "accept" && board.applied.includes(req.receipt)) return data;
  current(board.version, version);
  if (req.type === "save") {
    const ids = new Set(req.cards.map((c) => c.target));
    if (ids.size !== req.cards.length || board.cards.some((c) => !ids.has(c.target)))
      throw Error("编号重复，请用删除按钮逐条移除。");
    for (const card of req.cards) {
      const old = board.cards.find((c) => c.target === card.target);
      if (old && (card.revision !== old.revision || (card.basis !== old.basis && card.basis !== basis)))
        throw Error("计划已变化，请重新核对。");
      if (!old && (card.revision || (await getChapterPlan(card.target)) || (await db.chapters.get(card.target))))
        throw Error("目标章节已存在。");
      if (card.quote && !context.quotes.some((t) => t.quote.includes(card.quote)) && card.quote !== old?.quote)
        throw Error("原话无法定位。");
    }
    board.cards = req.cards;
  } else if (req.type === "accept") {
    if (req.basis !== basis) throw Error("讨论或卷纲已变化，请刷新。");
    for (const target of new Set(req.targets)) {
      const c = board.cards.find((c) => c.target === target);
      if (
        !c ||
        c.paused ||
        (c.basis && c.basis !== basis) ||
        (c.quote && !context.quotes.some((t) => t.quote.includes(c.quote)))
      )
        throw Error("提案已搁置或依据过期，请重新核对。");
      if (chapters.some((ch) => ch.id === target) || (await db.chapters.get(target)))
        throw Error("该章已有正文，请到工作台修改。");
      if (!c.objective || !c.conflict || !c.endingHook || !c.mustHappen.some(Boolean))
        throw Error("请补齐「" + c.title + "」的目标、冲突、必须发生和结尾钩子，再确认计划。");
      const input: ChapterPlanInput = { ...fields.parse(c), chapterId: target, volumeId: v, status: "ready" };
      const saved = await upsertChapterPlan(p, input, c.revision);
      c.revision = saved.revision;
      delete c.basis;
    }
    board.applied.push(req.receipt);
  } else {
    const c = board.cards.find((c) => c.target === req.target);
    if (!c) throw Error("提案已移除。");
    const plan = future.find((a) => a.chapterId === req.target);
    if (req.type === "reload") {
      if (!plan) throw Error("没有已保存计划。");
      Object.assign(c, fields.parse(plan), { revision: plan.revision, quote: "", basis: undefined });
    } else {
      if (req.reassign && (!future.some((a) => a.chapterId === req.reassign) || req.reassign === c.target))
        throw Error("请重新选择排期。");
      if (plan) {
        if (
          (await db.workspaceDrafts
            .where("projectId")
            .equals(p)
            .filter((d) => d.targetChapterId === c.target)
            .first()) ||
          (await db.candidates
            .where("targetId")
            .equals(c.target)
            .filter((x) => x.status === "pending")
            .first())
        )
          throw Error("请先处理该章的编辑副本或候选稿。");
        detachSchedule(p, c.target, req.reassign);
        await deleteChapterPlan(p, c.target, plan.id, c.revision);
      }
      board.cards = board.cards.filter((a) => a !== c);
    }
  }
  board.version++;
  boards.save(p, board, v);
  return getPlanning(p, v);
}
export async function getScenes(p: string, target: string) {
  const plan = await getChapterPlan(id.parse(target));
  if (!plan || plan.projectId !== p || plan.status === "draft") throw Error("请先确认章计划。");
  const view = await reading(p, plan.volumeId, target);
  const basis = stamp([
    plan.id,
    plan.revision,
    view.target?.revision,
    view.previous?.contentHash,
    view.volume?.revision,
    view.visible,
    view.hidden,
    view.state.orderRevision,
  ]);
  const stored = outlines.get(p, target) ?? { target, version: 0, basis, enabled: false, items: [] };
  const mask = redactor(plan, view.hidden);
  return {
    stored,
    basis,
    stale: basis !== stored.basis,
    plan: mask(JSON.stringify({ ...fields.parse(plan), forbiddenReveals: undefined })),
  };
}
export async function saveScenes(
  p: string,
  target: string,
  version: number,
  basis: string,
  items: z.infer<typeof scene>[],
  enabled: boolean,
) {
  const d = await getScenes(p, target);
  current(d.stored.version, version);
  if (basis !== d.basis) throw Error("依据过期，请重排。");
  outlines.save(
    p,
    outlineSchema.parse({ items, enabled: enabled && items.length > 0, target, basis, version: version + 1 }),
    target,
  );
  return getScenes(p, target);
}
