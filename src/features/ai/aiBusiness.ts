import {guidance} from "../studio/rules.ts";
import { finalStates, summaryGroups } from "../memory/volume.ts";
import { activeProfile } from "./aiStore.ts";
import { memory } from "../memory/port.ts";
import { reading, redact } from "../memory/context.ts";
import { getChapterPlan } from "../workbench/chapterPlanStore.ts";
import { validMemory } from "../../domain/writingRules.ts";
import { db } from "#workbench-db";
import { hashText } from "../../lib/contentHash.ts";
import { runText } from "../production/gatewayRun.ts";
import type { AIProviderConfig } from "./aiTypes.ts";
import { AIError } from "./aiClient.ts";
import { parseAIJson } from "../../lib/parseAIJson.ts";
import {
  RetrievalPlanSchema,
  VolumePlanningDraftSchema,
  type VolumePlanningDraft,
} from "./aiSchemas.ts";
import {
  retrievalPlanPrompt,
  chapterMemoryPrompt,
  volumeSummaryPrompt,
  volumePlanningConversationPrompt,
  volumePlanningDraftPrompt,
} from "./prompts.ts";
import type { Volume } from "../workbench/workbenchTypes.ts";
import type { NovelDocument } from "../documents/documentTypes.ts";
import { DOCUMENT_TYPE_LABELS } from "../documents/documentTypes.ts";
import type { VolumePlanningMessage } from "../volumePlanning/volumePlanningTypes.ts";
import { estimateTokens } from "../../lib/estimateTokens.ts";

export async function generateRetrievalPlan(
  config: AIProviderConfig, projectId: string, userIdea: string, targetId = projectId
) {
  if (memory()) {
    const plan=await getChapterPlan(targetId);
    if (!plan || plan.projectId!==projectId || plan.status==="draft") throw new AIError("请先确认章节执行计划。");
    const view=await reading(projectId,plan.volumeId,targetId);
    userIdea=redact(userIdea,plan,view.hidden);
  }
  const raw = await runText({ config, projectId, targetId, kind: "retrieval_plan", messages: retrievalPlanPrompt(userIdea) });
  const parsed = RetrievalPlanSchema.safeParse(parseAIJson<unknown>(raw));
  if (!parsed.success) {
    throw new AIError("AI 返回的检索计划结构无效，请重试。");
  }
  return parsed.data;
}

export async function summarizeChapterMemory(
  config: AIProviderConfig, projectId: string, chapterContent: string, chapterNumber: number, targetId: string
) {
  const chapter = await db.chapters.get(targetId);
  if (chapter && chapter.projectId !== projectId) throw new AIError("目标章节不属于这部作品。");
  const hash = hashText(chapterContent);
  return runText({ config, projectId, targetId, kind: "chapter_summary",
    messages: chapterMemoryPrompt(chapterContent, chapterNumber),
    sources: chapter && chapter.contentHash === hash
      ? [{ sourceType: "chapter", sourceId: targetId, revision: chapter.revision, title: chapter.title, contentHash: hash }]
      : [{ sourceType: "manual_context", sourceId: "manual", revision: 1, title: "编辑中的正文", contentHash: hash }],
  });
}

export async function generateVolumeSummary(
  config: AIProviderConfig,
  projectId: string,
  volumeId: string
): Promise<{ content: string; sourceRefs: NonNullable<NovelDocument["sourceRefs"]>; memoryRefs?:NovelDocument["memoryRefs"] }> {
  const docs = await db.documents
    .where("volumeId")
    .equals(volumeId)
    .toArray();
  const volumeChapters = await db.chapters.where("volumeId").equals(volumeId).toArray();
  const usableDocs = docs.filter(d => d.projectId === projectId && !d.stale && d.status !== "archived" &&
    (d.type !== "chapter_memory" || validMemory(d, volumeChapters.find(c => c.memoryDocumentId === d.id))));

  const outline = usableDocs
    .filter((d) => d.type === "volume_outline")
    .map((d) => d.content)
    .join("\n");
  const chapters = volumeChapters;
  const chapterNumberByMemoryId = new Map(
    chapters.flatMap((chapter) =>
      chapter.memoryDocumentId ? [[chapter.memoryDocumentId, chapter.volumeNumber] as const] : []
    )
  );
  const rows = usableDocs
    .filter((d) => d.type === "chapter_memory")
    .sort(
      (left, right) =>
        (chapterNumberByMemoryId.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
        (chapterNumberByMemoryId.get(right.id) ?? Number.MAX_SAFE_INTEGER)
    )
    .map((d) => `--- ${d.title} ---\n${d.content}`);
  const foreshadowing = usableDocs
    .filter((d) => d.type === "foreshadowing" || d.type === "unresolved_thread")
    .map((d) => d.content)
    .join("\n");
  const charStates = usableDocs
    .filter((d) => d.type === "character_state")
    .map((d) => d.content)
    .join("\n");

  const confirmed = await finalStates(projectId,volumeId);
  const sourceRefs = usableDocs
    .filter((document) =>
      [
        "volume_outline",
        "chapter_memory",
        "foreshadowing",
        "unresolved_thread",
        "character_state",
      ].includes(document.type)
    )
    .filter(d=>!memory() || d.type==="volume_outline" || d.type==="chapter_memory")
    .map((document) => ({
      sourceType: "document" as const,
      sourceId: document.id,
      revision: document.revision,
      contentHash: document.contentHash,
    }));
  const volume = await db.volumes.get(volumeId);
  if (!volume || volume.projectId !== projectId) throw new AIError("卷不属于这部作品。");
  const summarize=(messages:ReturnType<typeof volumeSummaryPrompt>)=>runText({config,projectId,targetId:volumeId,kind:"volume_summary",messages,
    sources:[...sourceRefs,{sourceType:"volume",sourceId:volume.id,revision:volume.revision,contentHash:String(volume.revision),title:volume.title}]});
  let memories=rows.join("\n\n");
  if (memory()) {
    const profile=await activeProfile("volume_summary");
    const limit=Math.min(16000,Math.floor((profile.contextWindow-profile.maxTokens-600)*0.8));
    const groups=summaryGroups(rows,limit);
    if (groups.length>1) {
      const notes:string[]=[];
      for(const [index,group] of groups.entries()) {
        notes.push(await summarize([{role:"system",content:"只依据本节交接，按时间简记事件和章末动作，保留专名。最多 350 字。"},
          {role:"user",content:"第 "+(index+1)+" 节\n"+group}]));
      }
      memories=notes.join("\n\n");
    }
  }
  const render=(threads:boolean)=>confirmed.filter(f=>(f.kind==="thread")===threads).map(f=>f.text).join("\n");
  const messages=volumeSummaryPrompt(outline,memories,memory()?render(true):foreshadowing,memory()?render(false):charStates);
  if (memory()) messages[0].content+=" 卷纲只作计划参考。人物终态和未回收伏笔只用所附确认记录，缺失处标注待核对。";
  const result=await summarize(messages);
  return { content:result, sourceRefs, memoryRefs:memory()?confirmed.map(({id,revision})=>({id,revision})):undefined };
}

const PLANNING_DOCUMENT_BUDGET = 18_000;

async function volumePlanningContext(
  volume: Volume,
  documents: NovelDocument[]
): Promise<{ content: string; sourceRefs: NonNullable<NovelDocument["sourceRefs"]> }> {
  const volumes = await db.volumes.where("projectId").equals(volume.projectId).toArray();
  const volumeById = new Map(volumes.map((item) => [item.id, item]));
  const chapters = await db.chapters.where("volumeId").equals(volume.id).toArray();
  const selected = documents
    .filter(document => document.projectId === volume.projectId && !document.stale && document.status !== "archived")
    .filter(d => d.type !== "chapter_memory" || validMemory(d, chapters.find(c => c.memoryDocumentId === d.id)))
    .filter((document) => document.content.trim())
    .filter((document) => {
      if (!document.volumeId || document.volumeId === volume.id) return true;
      const sourceVolume = volumeById.get(document.volumeId);
      return document.type === "volume_summary" && document.status === "confirmed" &&
        sourceVolume?.summaryDocumentId === document.id && sourceVolume.number < volume.number;
    })
    .sort((left, right) => {
      const rank = (document: NovelDocument) => {
        if (!document.volumeId) return ["outline", "style_guide", "character", "power_system"].includes(document.type) ? 0 : 2;
        if (document.volumeId === volume.id) return 1;
        return 3;
      };
      return rank(left) - rank(right) || right.priority.localeCompare(left.priority);
    });

  const included: NovelDocument[] = [];
  let usedTokens = 0;
  const documentContext = selected
    .flatMap((document) => {
      const maxChars = 3_600;
      const truncated = document.content.length > maxChars;
      const content = `${document.content.slice(0, maxChars)}${truncated ? "\n[资料已截断；需要时请在资料库查看全文]" : ""}`;
      const tokens = estimateTokens(content);
      if (usedTokens + tokens > PLANNING_DOCUMENT_BUDGET) return [];
      usedTokens += tokens;
      included.push(document);
      return [`### ${DOCUMENT_TYPE_LABELS[document.type]}：${document.title}\n${content}`];
    })
    .join("\n\n");

  return {
    content: `# 第 ${volume.number} 卷《${volume.title}》

- 状态：${volume.status}
- 本卷目标：${volume.goal || "未设定"}
- 设定范围：${volume.settingScope || "未设定"}
- 时间范围：${volume.timeScope || "未设定"}
- 主要冲突：${volume.mainConflict || "未设定"}
- 关键人物：${volume.keyCharacters.join("、") || "未设定"}
- 关键地点：${volume.keyLocations.join("、") || "未设定"}

## 本卷已有资料

${documentContext || "暂无可用资料。"}`,
    sourceRefs: [
      {
        sourceType: "volume" as const,
        sourceId: volume.id,
        revision: volume.revision,
        contentHash: String(volume.revision),
      },
      ...included.map((document) => ({
        sourceType: "document" as const,
        sourceId: document.id,
        revision: document.revision,
        contentHash: document.contentHash,
      })),
    ],
  };
}

export async function continueVolumePlanningConversation(
  config: AIProviderConfig,
  projectId: string,
  volume: Volume,
  documents: NovelDocument[],
  history: VolumePlanningMessage[],
  userMessage: string
): Promise<string> {
  const planningContext = await volumePlanningContext(volume, documents);
  const messages = volumePlanningConversationPrompt(
    planningContext.content,
    history.map((message) => ({
      role: message.role,
      content: message.content,
    })),
    userMessage
  );
  messages[0].content+=guidance(projectId,"planning");
  return runText({ config, projectId, targetId: volume.id, kind: "planning_chat", messages,
    sources: planningContext.sourceRefs });
}

export async function generateVolumePlanningDraft(
  config: AIProviderConfig,
  projectId: string,
  volume: Volume,
  documents: NovelDocument[],
  history: VolumePlanningMessage[]
): Promise<{ draft: VolumePlanningDraft; sourceRefs: NonNullable<NovelDocument["sourceRefs"]> }> {
  const transcript = history
    .map((message) => `${message.role === "user" ? "作者" : "AI 策划"}：${message.content}`)
    .join("\n\n");
  const planningContext = await volumePlanningContext(volume, documents);
  const messages = volumePlanningDraftPrompt(
    planningContext.content,
    transcript
  );
  messages[0].content+=guidance(projectId,"planning");
  const raw = await runText({ config, projectId, targetId: volume.id, kind: "planning_draft", messages,
    sources: planningContext.sourceRefs });
  const parsed = VolumePlanningDraftSchema.safeParse(parseAIJson<unknown>(raw));
  if (!parsed.success) {
    throw new AIError("AI 返回的卷策划草案结构无效，请继续补充信息后重试。");
  }
  return { draft: parsed.data, sourceRefs: planningContext.sourceRefs };
}
