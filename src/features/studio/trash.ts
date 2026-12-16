import { db } from "#workbench-db";
import { collection, optionalStore } from "./store.ts";
import type { Chapter, ChapterGroup, ChapterPlan } from "../workbench/workbenchTypes.ts";
import type { ChapterVersion } from "../workbench/chapterVersionTypes.ts";
import type { WorkspaceDraft } from "../production/productionTypes.ts";
import { generateId } from "../../lib/id.ts";

export type Deleted = {
  key: string;
  time: string;
  chapter: Chapter;
  versions: ChapterVersion[];
  plan?: ChapterPlan;
  groups: ChapterGroup[];
  draft?: WorkspaceDraft;
};
export const trash = collection<Deleted>("trash");
export async function retainDeleted(chapter: Chapter, time: string) {
  if (!optionalStore()) return;
  const { id, projectId: p } = chapter;
  const [versions, groups, plan, draft] = await Promise.all([
    db.chapterVersions.where("chapterId").equals(id).toArray(),
    db.chapterGroups.where("chapterId").equals(id).toArray(),
    db.chapterPlans.where("chapterId").equals(id).first(),
    db.workspaceDrafts.get(p + ":" + id),
  ]);
  const key = generateId();
  trash.save(p, { chapter, versions, groups, plan, draft, key, time }, key);
}
