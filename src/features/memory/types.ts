import { z } from "zod";
const id = z.string().trim().min(1).max(256);
const short = z.string().trim().min(1).max(800);
export const categories = {
  event: "事件",
  state: "人物状态",
  item: "物品归属",
  knowledge: "知情变化",
  thread: "伏笔",
  action: "接续动作",
  uncertain: "不确定项",
};
export const states = {
  pending: "待确认",
  confirmed: "已确认",
  conflict: "冲突",
  rejected: "已拒绝",
  archived: "已归档",
};
export const proposal = z.object({
  kind: z.enum(Object.keys(categories) as [keyof typeof categories]),
  subject: id,
  predicate: id,
  value: short,
  paragraph: id,
  quote: z
    .string()
    .min(1)
    .max(800)
    .refine((v) => !!v.trim()),
  offset: z.int().nonnegative().optional(),
});
export const extraction = z.object({ proposals: z.array(proposal).max(100) });
export const entry = proposal.extend({
  sourceId: id,
  sourceType: z.enum(["chapter", "document"]),
  sourceRevision: z.int().positive(),
  entityId: id.optional(),
  aliases: z.array(id).max(50).default([]),
  after: id,
  until: id.optional(),
  reader: id.optional(),
  public: z.boolean().default(false),
  learned: z
    .array(z.object({ who: id, chapter: id }))
    .max(100)
    .default([]),
  storyTime: z.string().max(256).optional(),
  reveal: id.optional(),
  due: id.optional(),
  resolved: id.optional(),
  includeQuote: z.boolean().default(false),
  pinned: z.boolean().default(false),
});
export const recordSchema = entry.extend({
  id,
  revision: z.int().positive(),
  entityId: id,
  sourceHash: id,
  start: z.int().optional(),
  end: z.int().optional(),
  issue: z.string().optional(),
  status: z.enum(Object.keys(states) as [keyof typeof states]),
  conflictWith: id.optional(),
  origin: z.enum(["manual", "extract-v1"]),
  updatedAt: id,
  signature: id,
});
export const archiveSchema = z.object({ versions: z.array(recordSchema), stale: z.array(id) });
export type Entry = z.infer<typeof entry>;
export type RecordVersion = z.infer<typeof recordSchema>;
export type Archive = z.infer<typeof archiveSchema>;
export type Decision = {
  id?: string;
  revision?: number;
  data?: Entry;
  status: RecordVersion["status"];
  replace?: boolean;
  distinct?: boolean;
};
export const decision = z.object({
  id: id.optional(),
  revision: z.int().positive().optional(),
  data: entry.optional(),
  status: recordSchema.shape.status,
  replace: z.boolean().optional(),
  distinct: z.boolean().optional(),
});
export type Passage = {
  chapter: string;
  revision: number;
  start: number;
  end: number;
  paragraphs: string[];
  hash: string;
  content: string;
};
export type Entity = { id: string; name: string; aliases: string[] };
export type Knowledge = {
  facts: (RecordVersion & { stale: boolean })[];
  entities: Entity[];
  knowledgeRevision: number;
  orderRevision: number;
};
export type MemoryPort = {
  load(project: string): Knowledge;
  review(project: string, input: Decision, origin?: RecordVersion["origin"]): RecordVersion;
  history(project: string, id: string): RecordVersion[];
  search(project: string, text: string, eligible?: string[]): Passage[];
  maintain(
    project: string,
    operation: "rebuild" | "clear" | "status",
  ): {
    fts: boolean;
    chunks: number;
    pending: number;
    jobs: { chapter: string; extraction: string }[];
  };
  job(project: string, chapter: string, state: string): void;
  export(project: string): Archive | undefined;
  import(project: string, data: Archive, map: (id: string) => string): void;
};
