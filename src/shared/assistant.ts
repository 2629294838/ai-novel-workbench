import { z } from "zod";
import { webResult, webSelection } from "./webSearch.ts";
import { profileId, resolveProfile, type Kind, type Library, type Meter, type ProfileId } from "./gateway.ts";

export type Purpose = "chat" | "draft";
export function assistantKind(volume: string | undefined, purpose: Purpose) {
  if (volume) return purpose === "draft" ? "planning_draft" : "planning_chat";
  return purpose === "draft" ? "creative_draft" : "creative_chat";
}

// Only a thread can override its two assistant tasks. Global deactivation still applies.
export function assistantProfile(library: Library, kind: Kind, project?: string, override?: ProfileId) {
  if (!["creative_chat", "creative_draft", "planning_chat", "planning_draft"].includes(kind)) return;
  const standard = resolveProfile(library, kind);
  if (!standard) return;
  const selected = override ? library.profiles.find((p) => p.id === override) : standard;
  if (!selected || (selected.projectId && selected.projectId !== project)) return;
  return selected;
}

export const materialLabels = {
  title: "作品名称",
  description: "作品简介",
  genre: "题材",
  outline: "全书大纲",
  world: "世界观",
  background: "世界背景",
  character: "角色档案",
  power_system: "力量体系",
  style_guide: "文风指南",
  foreshadowing: "伏笔与未解决线索",
  faction: "势力",
  location: "地点",
  note: "笔记",
  volume: "新建卷",
  goal: "本卷目标",
  volume_outline: "卷大纲",
  mainConflict: "本卷冲突",
  timeScope: "时间范围",
  settingScope: "设定范围",
  keyCharacters: "出场人物",
  keyLocations: "关键地点",
} as const;
export type Material = keyof typeof materialLabels;
export const states = {
  confirmed: "已确定",
  suggested: "提议",
  open: "待确认",
  conflict: "有冲突",
  rejected: "已否决",
} as const;
const id = z.string().trim().min(1).max(256);
const text = z.string().trim().min(1).max(100000);
const material = z.enum(Object.keys(materialLabels) as [Material, ...Material[]]);
export const extraction = z.strictObject({
  items: z
    .array(
      z.strictObject({
        kind: material,
        messageId: id,
        quote: text,
        state: z.enum(Object.keys(states) as [keyof typeof states, ...(keyof typeof states)[]]),
        targetId: id.optional(),
        name: id.optional(),
        before: text.optional(),
      }),
    )
    .max(80),
});
export const scopes = z.object({
  documents: z.boolean().default(true),
  chapters: z.boolean().default(true),
  memory: z.boolean().default(true),
  drafts: z.boolean().default(false),
  hybrid: z.boolean().default(false),
  references: z.array(id).max(12).default([]),
  omit: z.array(id).max(500).default([]),
  include: z.array(id).max(100).default([]),
  briefs: z
    .array(
      z.strictObject({ key: id, revision: z.int().positive(), content: z.string().trim().min(1).max(1600) }),
    )
    .max(100)
    .default([]),
});
export type Scope = z.infer<typeof scopes>;
export type Reference = {
  key: string;
  label: string;
  content: string;
  revision?: number;
  sourceId?: string;
  editable?: boolean;
  blocked?: boolean;
};
export const message = z.object({
  id,
  role: z.enum(["assistant", "user"]),
  content: z.string().max(1000000),
  createdAt: id,
  pinned: z.boolean().optional(),
  dismissed: z.boolean().optional(),
  model: z.string().optional(),
  sources: z.array(z.string()).optional(),
  web: z.array(webResult).max(5).optional(),
});
export type Message = z.infer<typeof message>;
export type Choice = {
  id: string;
  kind: Material;
  label: string;
  state: keyof typeof states;
  messageId: string;
  quote: string;
  before: string;
  after: string;
  targetId?: string;
  revision?: number;
  origin?: "legacy";
  volumeName?: string;
};
export type Impact = { id: string; number: number; title: string; reason: string; revision: number };
export type Proposal = {
  id: string;
  items: Choice[];
  impact: Impact[];
  base: string;
  evidence?: string;
  warnings: string[];
  legacy?: boolean;
};
export type Decision = { id: string; thread: string; messageId: string; content: string; createdAt: string };
export type Thread = {
  id: string;
  projectId?: string;
  volumeId?: string;
  title: string;
  messages: Message[];
  updatedAt: string;
  archived?: boolean;
  pinned?: boolean;
  proposal?: Proposal;
  scope: Scope;
  models?: Partial<Record<Purpose, ProfileId>>;
  error?: string;
  partial?: string;
  running?: { id: string; kind: "chat" | "draft"; model: string; run?: string };
  sources?: string[];
  meter?: Meter;
  notice?: string;
  lastApplied?: string;
};
export type Summary = Pick<
  Thread,
  "id" | "title" | "projectId" | "volumeId" | "updatedAt" | "archived" | "pinned" | "running"
> & { count: number };
export type ItemEdit = { id: string; after: string };
export type Receipt = {
  id: string;
  thread: string;
  projectId: string;
  items: Choice[];
  impact: Impact[];
  createdAt: string;
  restored?: boolean;
};
export type Room = {
  digest?:import("../features/studio/conversation.ts").Digest;
  threads: Summary[];
  thread?: Thread;
  decisions: Decision[];
  changes: Receipt[];
  book?: string;
  volume?: string;
  purpose?: "chat" | "draft";
  referenceToken?: string;
  sources?: Reference[];
  selected?: string[];
  preview?: Proposal;
  previewTitle?: string;
  token?: string;
  mode?: string;
};
export const request = z
  .strictObject({
    action: z.enum([
      "list",
      "new",
      "open",
      "rename",
      "pin",
      "archive",
      "remove",
      "clear",
      "edit",
      "delete",
      "star",
      "dismiss",
      "branch",
      "decide",
      "forget",
      "scope",
      "model",
      "preview",
      "send",
      "retry",
      "organize",
      "stop",
      "discard",
      "review",
      "apply",
    ]),
    project: id.optional(),
    volume: id.optional(),
    thread: id.optional(),
    revision: id.optional(),
    target: id.optional(),
    text: text.optional(),
    purpose: z.enum(["chat", "draft"]).optional(),
    profileId: profileId.nullable().optional(),
    referenceToken: id.optional(),
    web: webSelection.optional(),
    scope: scopes.optional(),
    token: id.optional(),
    title: id.optional(),
    edits: z
      .array(z.strictObject({ id, after: text }))
      .min(1)
      .max(80)
      .optional(),
  })
  .refine((r) =>
    r.action === "model" ? !!r.purpose && r.profileId !== undefined : r.profileId === undefined,
  )
  .refine((r) => !r.web || r.action === "send" || (r.action === "preview" && r.purpose === "chat"));
export type AssistantRequest = z.infer<typeof request>;
export const archive = z.object({
  threads: z.array(
    z.object({
      id,
      title: id,
      volumeId: id.optional(),
      updatedAt: id,
      archived: z.boolean().optional(),
      pinned: z.boolean().optional(),
      messages: z.array(message),
    }),
  ),
  decisions: z.array(z.object({ id, thread: id, messageId: id, content: text, createdAt: id })),
});
export type ChatArchive = z.infer<typeof archive>;
export type ArchivePort = {
  export: (project: string) => ChatArchive | undefined;
  import: (project: string, data: ChatArchive, map: (id: string) => string) => void;
};
export function assistantPort(db: unknown) {
  return (db as { assistant?: ArchivePort }).assistant;
}
