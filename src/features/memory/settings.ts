import { z } from "zod";
import type { NovelDocument, DocumentType } from "../documents/documentTypes.ts";
import type { Volume } from "../workbench/workbenchTypes.ts";
import type { SourceRevisionRef } from "../production/productionTypes.ts";

export const volumeFields = {
  goal: "卷目标",
  settingScope: "地域与设定",
  timeScope: "时间范围",
  mainConflict: "本卷冲突",
  keyCharacters: "出场人物",
  keyLocations: "主要地点",
} as const;
export type Field = keyof typeof volumeFields;
export const supportsSetting = (type: DocumentType) =>
  [
    "outline",
    "volume_outline",
    "arc",
    "character",
    "faction",
    "location",
    "power_system",
    "style_guide",
    "foreshadowing",
    "note",
  ].includes(type);
export const defaultPurpose = (type: string) =>
  ["outline", "volume_outline", "style_guide", "arc", "volume"].includes(type)
    ? ("fixed" as const)
    : ("related" as const);
const id = z.string().trim().min(1).max(256);
const rev = z.int().positive();
export const selection = z.object({
  kind: z.enum(["document", "volume"]),
  sourceId: id,
  revision: rev,
  field: z.enum(Object.keys(volumeFields) as [Field, ...Field[]]).optional(),
  purpose: z.enum(["fixed", "related"]),
  start: z.int().nonnegative().optional(),
  end: z.int().positive().optional(),
  useLabels: z.boolean().optional(),
  summary: z.string().trim().min(1).max(3000).optional(),
  aliases: z.array(id).max(32).optional(),
  scopeVolume: id.optional(),
  target: id.optional(),
  after: id.optional(),
  until: id.optional(),
  pov: id.optional(),
  stateKey: id.optional(),
  disabled: z.boolean().optional(),
});
export type Selection = z.infer<typeof selection>;
export const storedSetting = selection.extend({
  id,
  version: rev,
  hash: id,
  type: id,
  ownerVolume: id.optional(),
  issue: z.string().optional(),
});
export type Rule = z.infer<typeof storedSetting>;
export type SettingsArchive = { enabled: boolean; rules: Rule[] };
export const settingOperation = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("save"),
    items: z
      .array(selection.extend({ id: id.optional(), version: rev.optional() }))
      .min(1)
      .max(500),
  }),
  z.object({ action: z.literal("delete"), id, version: rev }),
  z.object({ action: z.literal("toggle"), id, version: rev, disabled: z.boolean() }),
  z.object({ action: z.literal("automatic"), enabled: z.boolean() }),
  z.object({ action: z.literal("rebuild") }),
  z.object({ action: z.literal("clear") }),
]);
export type SettingOperation = z.infer<typeof settingOperation>;
export type SettingPart = {
  key: string;
  rule: Rule;
  start: number;
  end: number;
  text: string;
  source: SourceRevisionRef;
  type: string;
  weight: number;
};
export type SettingsPort = {
  export(project: string): SettingsArchive | undefined;
  import(project: string, data: SettingsArchive, map: (id: string) => string): void;
  list(project: string): SettingsArchive & { chunks: number; indexed: boolean };
  change(project: string, op: SettingOperation): void;
  parts(project: string): SettingPart[];
  search(project: string, query: string, keys: string[]): string[];
};
export function sourceText(source: NovelDocument | Volume, field?: Field) {
  if ("content" in source) return source.content;
  if (!field) return "";
  const value = source[field];
  return Array.isArray(value) ? value.join("、") : (value ?? "");
}
export type Adjustments = { include?: string[]; pin?: string[]; exclude?: string[] };
export const adjustments = z.object({
  include: z.array(id).max(200).optional(),
  pin: z.array(id).max(200).optional(),
  exclude: z.array(id).max(200).optional(),
});
export type Evidence = {
  settingKey: string;
  ruleId: string;
  permission: number;
  sourceId: string;
  hash: string;
  start: number;
  end: number;
  revision: number;
};
export type SettingChoice = {
  key: string;
  sourceId: string;
  kind: "document" | "volume";
  title: string;
  excerpt: string;
  reason: string;
  fixed: boolean;
  scope: string;
  version: number;
  start: number;
  end: number;
  ruleId: string;
  revision: number;
};
