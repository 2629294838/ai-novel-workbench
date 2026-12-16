import type { Manuscript, Note, Point } from "../production/refinement.ts";
import { assistantPort } from "../../shared/assistant.ts";
import { repository } from "../memory/port.ts";
import { settings } from "../memory/settingCommands.ts";
import {importStudio} from "../studio/archive.ts";
import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import type { ExportData } from "./exportProject.ts";
import { countWords, hashText } from "../../lib/contentHash.ts";
import { estimateTokens } from "../../lib/estimateTokens.ts";

export async function importProject(file: File): Promise<string> {
  return importPackage(JSON.parse(await file.text()));
}

export async function importPackage(data: ExportData): Promise<string> {

  if (![1, 2, 3, 4, 5].includes(data.version) || !data.project || !data.project.title) {
    throw new Error("无效的导出文件格式");
  }

  // 历史快照可能指向已删除的资料。保留历史，明确列出缺项，禁止回指原书。
  const issues = new Set<string>();
  const sourceIds = new Map([
    ["document", new Set(data.documents?.map(d => d.id))],
    ["volume", new Set(data.volumes?.map(v => v.id))],
    ["chapter", new Set(data.chapters?.map(c => c.id))],
    ["story_fact", new Set(data.storyFacts?.map(f => f.id))],
    ["chapter_plan", new Set(data.chapterPlans?.map(p => p.id))],
    ["manual_context", new Set(data.contextPacks?.map(p => p.id))],
  ]);
  const check = (kind: string, value?: string) => {
    if (value && !sourceIds.get(kind)?.has(value)) issues.add(`缺少 ${kind} 来源 ${value}`);
  };
  check("volume", data.project.activeVolumeId);
  for (const v of data.volumes ?? []) {
    check("document", v.outlineDocumentId);
    check("document", v.summaryDocumentId);
  }
  for (const chapter of data.chapters ?? []) {
    check("document", chapter.memoryDocumentId);
    check("volume", chapter.volumeId);
  }
  for (const draft of data.workspaceDrafts ?? []) check("manual_context", draft.contextPackId);

  // Regenerate IDs to avoid collisions
  const idMap = new Map<string, string>();
  const newProjectId = generateId();
  idMap.set(data.project.id, newProjectId);

  const remapId = (oldId: string) => {
    if (!idMap.has(oldId)) idMap.set(oldId, generateId());
    return idMap.get(oldId)!;
  };

  data.project.id = newProjectId;
  data.project.description ??= "";
  data.project.activeVolumeId = data.project.activeVolumeId
    ? remapId(data.project.activeVolumeId)
    : undefined;
  data.project.createdAt = data.project.createdAt ?? new Date().toISOString();
  data.project.updatedAt = new Date().toISOString();

  // Remap volumes
  const volumes = (data.volumes ?? []).map((v) => ({
    ...v,
    id: remapId(v.id),
    projectId: newProjectId,
    outlineDocumentId: v.outlineDocumentId ? remapId(v.outlineDocumentId) : undefined,
    summaryDocumentId: v.summaryDocumentId ? remapId(v.summaryDocumentId) : undefined,
    revision: v.revision ?? 1,
  }));

  // Remap documents
  const remapSourceId = (sourceType: string, sourceId: string) => {
    if (sourceType === "manual_context" && sourceId === "manual") return sourceId;
    check(sourceType, sourceId);
    return remapId(sourceId);
  };

  function remapRunInput(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(remapRunInput);
    if (!input || typeof input !== "object") return input;
    return Object.fromEntries(Object.entries(input).map(([key, value]) => [
      key, typeof value === "string" && /^(project|chapter|volume|source|contextPack|target|document)Id$/.test(key)
        ? remapId(value) : remapRunInput(value),
    ]));
  }

  const documents = (data.documents ?? []).map((d) => ({
    ...d,
    id: remapId(d.id),
    projectId: newProjectId,
    volumeId: d.volumeId ? remapId(d.volumeId) : undefined,
    memoryRefs: d.memoryRefs?.map(r=>({...r,id:remapId(r.id)})),
    sourceRefs: d.sourceRefs?.map((source) => ({
      ...source,
      sourceId: remapSourceId(source.sourceType, source.sourceId),
    })),
    revision: d.revision ?? 1,
    contentHash: d.contentHash ?? hashText(d.content ?? ""),
  }));

  // Remap chapters
  const remapManuscript = (base: Manuscript) => ({
    ...base, projectId: newProjectId, targetId: remapId(base.targetId),
    candidateId: base.candidateId && remapId(base.candidateId),
  });
  const remapNotes = (rows?: Note[]) => rows?.map(n => ({
    ...n, id: remapId(n.id), base: remapManuscript(n.base),
  }));
  const remapPoint = (point: Point): Point => ({
    ...point,
    note: point.note && { ...point.note, id: remapId(point.note.id) },
    report: point.report && { ...point.report, runId: remapId(point.report.runId) },
    related: point.related?.map(row => ({ ...row, runId: remapId(row.runId) })),
    redo: point.redo && { ...point.redo, runId: remapId(point.redo.runId) },
  });
  const chapters = (data.chapters ?? []).map((c) => ({
    ...c,
    notes:remapNotes(c.notes),
    id: remapId(c.id),
    projectId: newProjectId,
    volumeId: c.volumeId ? remapId(c.volumeId) : undefined,
    chapterGroupId: c.chapterGroupId ? remapId(c.chapterGroupId) : undefined,
    contextPackId: c.contextPackId ? remapId(c.contextPackId) : undefined,
    memoryDocumentId: c.memoryDocumentId ? remapId(c.memoryDocumentId) : undefined,
    referencedCharacterIds: c.referencedCharacterIds?.map(remapId),
    referencedForeshadowingIds: c.referencedForeshadowingIds?.map(remapId),
    referencedDocumentIds: c.referencedDocumentIds?.map(remapId),
    revision: c.revision ?? 1,
    contentHash: c.contentHash ?? hashText(c.content ?? ""),
    wordCount: c.wordCount ?? countWords(c.content ?? ""),
  }));

  // Remap chapter groups and versions
  const chapterGroups = (data.chapterGroups ?? []).map((group) => ({
    ...group,
    id: remapId(group.id),
    projectId: newProjectId,
    chapterId: remapId(group.chapterId),
    volumeId: group.volumeId ? remapId(group.volumeId) : undefined,
    removedSectionIds: (group.removedSectionIds ?? []).map(remapId),
  }));

  const chapterVersions = (data.chapterVersions ?? []).map((version) => ({
    ...version,
    id: remapId(version.id),
    chapterId: remapId(version.chapterId),
  }));

  const remapChunk=(id:string)=>id.startsWith("s:")?"s:"+remapId(id.slice(2,id.lastIndexOf(":")))+id.slice(id.lastIndexOf(":")):remapId(id);
  // Remap context packs
  const contextPacks = (data.contextPacks ?? []).map((cp) => ({
    ...cp,
    memory: undefined,
    id: remapId(cp.id),
    chapterRequestId: cp.chapterRequestId ? remapId(cp.chapterRequestId) : generateId(),
    guard: cp.guard && {
      ...cp.guard,
      targetId: remapId(cp.guard.targetId),
      order: cp.guard.order.map(remapId),
      previousMemoryId: cp.guard.previousMemoryId ? remapId(cp.guard.previousMemoryId) : undefined,
      planId: cp.guard.planId ? remapId(cp.guard.planId) : undefined,
      confirmedFactIds: cp.guard.confirmedFactIds.map(remapId),
    },
    requiredMatches: cp.requiredMatches?.map(m => ({ ...m, documentIds: m.documentIds.map(remapId) })),
    projectId: newProjectId,
    volumeId: cp.volumeId ? remapId(cp.volumeId) : undefined,
    selectedDocumentIds: cp.selectedDocumentIds.map(remapId),
    sections: cp.sections.map((section) => ({
      ...section,
      id: remapId(section.id),
      sourceDocumentIds: section.sourceDocumentIds.map(remapId),
    })),
    blockingWarnings: cp.blockingWarnings ?? [],
    omitted: (cp.omitted ?? []).map((item) => ({ ...item, documentId: remapChunk(item.documentId) })),
    sourceRefs: cp.sourceRefs?.map((source) => ({
      ...source,
      sourceId: remapSourceId(source.sourceType, source.sourceId),
    })),
    estimatedTokens:
      cp.estimatedTokens ??
      cp.sections.reduce((total, section) => total + estimateTokens(section.content), 0),
    tokenBudget: cp.tokenBudget ?? 0,
  }));

  const generationRuns = (data.generationRuns ?? []).map((run) => ({
    ...run,
    input: remapRunInput(run.input),
    id: remapId(run.id),
    projectId: newProjectId,
  }));

  const contextSnapshots = (data.contextSnapshots ?? []).map((snapshot) => ({
    ...snapshot,
    refinement: snapshot.refinement && {
      ...snapshot.refinement, imported: true, base: remapManuscript(snapshot.refinement.base),
      points: snapshot.refinement.points.map(remapPoint),
    },
    review: snapshot.review && { ...snapshot.review, imported:true, targetId:remapId(snapshot.targetId),
      candidateId:snapshot.review.candidateId && remapId(snapshot.review.candidateId),
      planId:remapId(snapshot.review.planId), volumeId:snapshot.review.volumeId && remapId(snapshot.review.volumeId) },
    memory: snapshot.memory && {
      ...snapshot.memory,
      trace: undefined,
      adjustments:snapshot.memory.adjustments&&{
       include:snapshot.memory.adjustments.include?.map(remapChunk),
       exclude:snapshot.memory.adjustments.exclude?.map(remapChunk),
       pin:snapshot.memory.adjustments.pin?.map(remapChunk),
      },
      omitted: (snapshot.memory.omitted ?? []).map(item=>({...item,documentId:remapChunk(item.documentId)})),
      visible: snapshot.memory.visible.map(value=> {
        const cut=value.lastIndexOf("@");
        return remapId(value.slice(0,cut))+value.slice(cut);
      }),
      selections:snapshot.memory.selections.map(item=>({...item,sectionId:remapId(item.sectionId),
        settingKey:item.settingKey&&remapChunk(item.settingKey),ruleId:item.ruleId&&remapId(item.ruleId),
        duplicates:item.duplicates?.map(d=>({...d,sourceId:remapId(d.sourceId),ruleId:remapId(d.ruleId),settingKey:remapChunk(d.settingKey)})),
        factId:item.factId && remapId(item.factId),sourceId:item.sourceId && remapId(item.sourceId)})),
    },
    removedSectionIds: snapshot.removedSectionIds?.map(remapId),
    id: remapId(snapshot.id),
    projectId: newProjectId,
    targetId: remapId(snapshot.targetId),
    contextPackId: snapshot.contextPackId ? remapId(snapshot.contextPackId) : undefined,
    sources: snapshot.sources.map((source) => ({
      ...source,
      sourceId: remapSourceId(source.sourceType, source.sourceId),
    })),
  }));

  const productionRuns = (data.productionRuns ?? []).map((run) => ({
    ...run,
    status: run.status === "running" || run.status === "queued" || run.status === "verify" ? "interrupted" as const : run.status,
    id: remapId(run.id),
    projectId: newProjectId,
    targetId: remapId(run.targetId),
    contextSnapshotId: remapId(run.contextSnapshotId),
    logicalRunId: run.logicalRunId && remapId(run.logicalRunId),
    attemptId: run.attemptId && remapId(run.attemptId),
    seed: run.seed && { ...run.seed, volumeId: run.seed.volumeId && remapId(run.seed.volumeId),
      contextPackId: run.seed.contextPackId && remapId(run.seed.contextPackId) },
    artifactId: remapId(run.artifactId),
    candidateId: run.candidateId ? remapId(run.candidateId) : undefined,
  }));

  const runArtifacts = (data.runArtifacts ?? []).map((artifact) => ({
    ...artifact,
    chapterReview: undefined, // Revalidate imported reports against their frozen quotes.
    id: remapId(artifact.id),
    projectId: newProjectId,
    runId: remapId(artifact.runId),
  }));

  const candidates = (data.candidates ?? []).map((candidate) => ({
    ...candidate,
    notes:remapNotes(candidate.notes),
    revisions: candidate.revisions?.map(batch => ({
      ...batch, base: remapManuscript(batch.base),
      items: batch.items.map(item => ({ ...item, runId: remapId(item.runId), point: remapPoint(item.point) })),
    })),
    id: remapId(candidate.id),
    projectId: newProjectId,
    targetId: remapId(candidate.targetId),
    runId: remapId(candidate.runId),
    contextSnapshotId: remapId(candidate.contextSnapshotId),
    volumeId: candidate.volumeId ? remapId(candidate.volumeId) : undefined,
    contextPackId: candidate.contextPackId ? remapId(candidate.contextPackId) : undefined,
  }));

  const adoptionReceipts = (data.adoptionReceipts ?? []).map((receipt) => ({
    ...receipt,
    id: remapId(receipt.id),
    projectId: newProjectId,
    candidateId: remapId(receipt.candidateId),
    targetId: remapId(receipt.targetId),
    postAdoptionTaskIds: receipt.postAdoptionTaskIds?.map(remapId),
  }));

  const workspaceDrafts = (data.workspaceDrafts ?? []).map((draft) => {
    const chapterId = draft.chapterId ? remapId(draft.chapterId) : undefined;
    const targetChapterId = draft.targetChapterId ? remapId(draft.targetChapterId) : undefined;
    const volumeId = draft.volumeId ? remapId(draft.volumeId) : undefined;
    return {
      ...draft,
      contextPackId: draft.contextPackId ? remapId(draft.contextPackId) : undefined,
      removedSectionIds: (draft.removedSectionIds ?? []).map(remapId),
      id: draft.planned&&targetChapterId?newProjectId+":plan:"+targetChapterId:`${newProjectId}:${chapterId ?? `new:${volumeId ?? "unassigned"}`}`,
      projectId: newProjectId,
      chapterId,
      targetChapterId,
      volumeId,
    };
  });

  const postAdoptionTasks = (data.postAdoptionTasks ?? []).map((task) => ({
    ...task,
    automatic: false,
    status: task.status === "running" ? (task.dispatched === false ? "pending" as const : "verify" as const) : task.status,
    attemptId: undefined,
    leaseUntil: undefined,
    id: remapId(task.id),
    projectId: newProjectId,
    chapterId: remapId(task.chapterId),
    outputDocumentId: task.outputDocumentId ? remapId(task.outputDocumentId) : undefined,
  }));

  const volumePlanningSessions = (data.volumePlanningSessions ?? []).map(
    (session) => ({
      ...session,
      draftSourceRefs: session.draftSourceRefs?.map(ref => ({
        ...ref, sourceId: remapSourceId(ref.sourceType, ref.sourceId),
      })),
      id: remapId(session.id),
      projectId: newProjectId,
      volumeId: remapId(session.volumeId),
      messages: session.messages.map((message) => ({
        ...message,
        id: remapId(message.id),
      })),
    })
  );

  const chapterPlans = (data.chapterPlans ?? []).map((plan) => ({
    expectedWordCount: 3000,
    ...plan,
    id: remapId(plan.id),
    projectId: newProjectId,
    chapterId: remapId(plan.chapterId),
    volumeId: plan.volumeId ? remapId(plan.volumeId) : undefined,
  }));

  const storyFacts = (data.storyFacts ?? []).map((fact) => ({
    ...fact,
    id: remapId(fact.id),
    projectId: newProjectId,
    volumeId: fact.volumeId ? remapId(fact.volumeId) : undefined,
    afterChapterId: fact.afterChapterId ? remapId(fact.afterChapterId) : undefined,
    sourceChapterId: fact.sourceChapterId ? remapId(fact.sourceChapterId) : undefined,
  }));

  data.project.importIssues = [...issues];
  // Save everything in a transaction
  await db.transaction(
    "rw",
    [
      db.projects,
      db.volumes,
      db.documents,
      db.chapters,
      db.chapterGroups,
      db.chapterVersions,
      db.contextPacks,
      db.generationRuns,
      db.contextSnapshots,
      db.productionRuns,
      db.runArtifacts,
      db.candidates,
      db.adoptionReceipts,
      db.workspaceDrafts,
      db.postAdoptionTasks,
      db.volumePlanningSessions,
      db.chapterPlans,
      db.storyFacts,
    ],
    async () => {
      await db.projects.add(data.project);
      await db.volumes.bulkAdd(volumes);
      await db.documents.bulkAdd(documents);
      await db.chapters.bulkAdd(chapters);
      await db.chapterGroups.bulkAdd(chapterGroups);
      await db.chapterVersions.bulkAdd(chapterVersions);
      await db.contextPacks.bulkAdd(contextPacks);
      await db.generationRuns.bulkAdd(generationRuns);
      await db.contextSnapshots.bulkAdd(contextSnapshots);
      await db.productionRuns.bulkAdd(productionRuns);
      await db.runArtifacts.bulkAdd(runArtifacts);
      await db.candidates.bulkAdd(candidates);
      await db.adoptionReceipts.bulkAdd(adoptionReceipts);
      await db.workspaceDrafts.bulkAdd(workspaceDrafts);
      await db.postAdoptionTasks.bulkAdd(postAdoptionTasks);
      await db.volumePlanningSessions.bulkAdd(volumePlanningSessions);
      await db.chapterPlans.bulkAdd(chapterPlans);
      await db.storyFacts.bulkAdd(storyFacts);
      if(data.studio)importStudio(newProjectId,data.studio,remapId);
      if (data.assistant) assistantPort(db)?.import(newProjectId, data.assistant, remapId);
      if(data.settings){
        const entities=new Set(data.knowledge?.versions.map(v=>v.entityId));
        settings()?.import(newProjectId,{...data.settings,rules:data.settings.rules.map(r=>({...r,pov:r.pov&&entities.has(r.pov)?remapId(r.pov):r.pov}))},remapId);
      }
      if (data.knowledge) repository().import(newProjectId,data.knowledge,remapId);
    }
  );

  return newProjectId;
}
