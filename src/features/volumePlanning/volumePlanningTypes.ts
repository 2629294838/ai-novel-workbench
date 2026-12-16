import type { VolumePlanningDraft } from "../ai/aiSchemas.ts";
import type { NovelDocument } from "../documents/documentTypes.ts";

export type VolumePlanningMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
};

export type VolumePlanningSession = {
  id: string;
  version: number;
  projectId: string;
  volumeId: string;
  messages: VolumePlanningMessage[];
  draft?: VolumePlanningDraft;
  /** 生成当前草案时真正放入提示词的资料快照。 */
  draftSourceRefs?: NonNullable<NovelDocument["sourceRefs"]>;
  adoptedAt?: string;
  adoptedVolumeRevision?: number;
  createdAt: string;
  updatedAt: string;
};
