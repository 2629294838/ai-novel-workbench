import { liveQuery as legacyQuery } from "dexie";
import { withLocalCopy } from "./pending";
import { commands } from "./commands";
import { readChapterRows } from "./queries";
import { downloadManuscript, downloadPackage } from "./exportProject";
import { api, GatewayError, readEvents } from "../ai/gateway";
import { AIError } from "../ai/aiClient";
import { CandidateConflictError } from "../production/chapterAdoption";
import { generateChapterCandidate as legacyGenerate, type GenerateChapterCandidateInput } from "../production/chapterProduction";
import { cancelRun as legacyCancel, recoverRun as legacyRecover, UncertainRun, type Running } from "../production/gatewayRun";
import { checkpointSchema, consume, type Checkpoint } from "../../shared/gateway";

// Only the isolated v1/v2 regression harnesses inject this constant. A failed
// service request must never switch a production editor to the old database.
declare const __LEGACY_TEST__: boolean;
export const legacyTest = typeof __LEGACY_TEST__ !== "undefined" && __LEGACY_TEST__;
type Operations = typeof commands;
async function invoke(name: keyof Operations, args: unknown[]) {
  try {
    const requestId = name === "saveChapter" ? crypto.randomUUID() : undefined;
    const send = () => api("/v1/workspace/" + name, "POST", { args, requestId });
    const response = await send().catch(error => {
      if (requestId && error instanceof GatewayError && error.code === "offline") return send();
      throw error;
    }) as { value?: unknown };
    return response.value;
  } catch (error) {
    if (error instanceof Error && error.name === "CandidateConflictError") throw new CandidateConflictError(error.message);
    if (error instanceof Error && error.name === "AIError") throw new AIError(error.message);
    throw error;
  }
}

const client = legacyTest ? commands : Object.fromEntries(Object.keys(commands).map(key => [
  key, (...args: unknown[]) => invoke(key as keyof Operations, args),
])) as Operations;
export const {
  getSettingChoices, getSettings, changeSettings, saveSettingDocument, getVectorStatus, changeVectors, lookupMemory, listMemory, reviewMemory, memoryHistory, searchMemory, manageIndex, extractMemory,
  setHistoryArchived, endMemoryTask, deleteLegacyRun,
  discardDraft, getVolumeRemoval, deleteVolume, deleteChapterVersion,
  completePlanning, createProject, listProjects, getProject, updateProject, deleteProject, createVolume, listVolumes,
  getVolume, getActiveVolume, updateVolume, setActiveVolume, getVolumeCompletionIssues, beginVolumeClosing,
  completeVolume, confirmVolumeSummary, reopenVolume, createChapter, getChapter, getChapterInProject,
  listChaptersByProject, listChaptersByVolume, deleteChapter, countChaptersByVolume,
  countChaptersWithMemoryByVolume, clearChapterReview, moveChapterWithinVolume, getChapterPlan,
  upsertChapterPlan, deleteChapterPlan, getChapterGroupByChapterId, listVersionsByChapter, getVersion,
  buildLocalContextPack, saveVolumeSummary, createDocument, getDocument, listDocumentsByProject,
  listDocumentsByVolume, updateDocument, deleteDocument, countUnresolvedThreadsByVolume, listStoryFacts,
  upsertStoryFact, setStoryFactStatus, deleteStoryFact, getVolumePlanningSession,
  appendVolumePlanningMessage, saveVolumePlanningDraft, clearVolumePlanningSession, changeVolumePlanningSession,
  adoptVolumePlanningDraft, saveChapter, restoreVersion, finalizeChapter, adoptChapterCandidate,
  getRefinementDesk, changeRefinementNote, prepareRefinement, previewRefinement, changeRefinement,
  prepareChapterReview, getChapterReviews, changeChapterReview,
  preflightChapter, checkPreviousMemory, prepareChapter, getLatestPendingCandidate, getCandidateInProject,
  rejectChapterCandidate, listProductionRuns, runChapterMemoryTask, finishUncertainTask,
  listPostAdoptionTasks, finishVerified, listRunsByProject, getRun, generateRetrievalPlan,
  summarizeChapterMemory, generateVolumeSummary, continueVolumePlanningConversation,
  generateVolumePlanningDraft, loadDraft, checkProjectHealth, projectPackage, manuscriptData,
  importPackage, getPack, packDocuments, runningRequests, readRun, completedCandidate,
} = client;

export async function listChapterRows(projectId: string) {
  try { return await client.listChapterRows(projectId); }
  catch (error) {
    // 开发时界面可能先于本机服务更新。旧服务用已有只读接口核验交接。
    if (!(error instanceof GatewayError) || error.code !== "endpoint_missing") throw error;
    return readChapterRows(projectId, listChaptersByProject, packDocuments);
  }
}

export const saveDraft: Operations["saveDraft"] = (...args) => legacyTest ? commands.saveDraft(...args)
  : withLocalCopy({ name: "saveDraft", args }, () => client.saveDraft(...args));
export const saveCandidateEdit: Operations["saveCandidateEdit"] = (...args) => legacyTest ? commands.saveCandidateEdit(...args)
  : withLocalCopy({ name: "saveCandidateEdit", args }, () => client.saveCandidateEdit(...args));

export async function exportProject(id: string) { downloadPackage(await projectPackage(id)); }
export async function exportManuscript(id: string, format: "markdown" | "text" = "markdown") {
  downloadManuscript(await manuscriptData(id), format);
}
export async function importProject(file: File) {
  if (file.size > 64_000_000) throw new Error("项目包过大，请选择 64 MB 以内的 JSON 备份。");
  return importPackage(JSON.parse(await file.text()));
}

export function liveQuery<T>(query: () => Promise<T>) {
  if (legacyTest) return legacyQuery(query);
  return { subscribe(notify: (data: T) => void) {
    let active = true;
    let timer: number;
    let last: string | undefined;
    const refresh = async () => {
      try {
        const { version } = await api("/v1/workspace/version") as { version: string };
        if (last !== version && active) {
          const data = await query();
          if (active) notify(data);
          last = version;
        }
      } catch { last = undefined; }
      if (active) timer = window.setTimeout(refresh, document.hidden ? 4000 : 800);
    };
    void refresh();
    return { unsubscribe() { active = false; clearTimeout(timer); } };
  } };
}

const path = (run: Running) => `/v1/projects/${run.projectId}/runs/${run.logicalRunId}`;
export async function cancelRun(run: Running) {
  if (legacyTest) return legacyCancel(run);
  await api(path(run) + "/cancel", "POST", { attemptId: run.attemptId });
}
export async function recoverRun(run: Running) {
  if (legacyTest) return legacyRecover(run);
  const current = await readRun(run.id);
  if (current?.status === "verify") throw new UncertainRun();
  if (current?.status === "running") await observe(run);
}

// SQLite is the sole consumer that commits a model result. An SSE disconnect
// only resubscribes the view and can never create another generation.
async function observe(run: Running, onChunk?: (text: string) => void) {
  const query = "?attemptId=" + run.attemptId;
  let state: Checkpoint = { runId: run.logicalRunId, attemptId: run.attemptId, seq: 0, text: "", status: "running" };
  for (let tries = 0; state.status === "running"; tries++) {
    try {
      if (tries || run.seq) {
        const snapshot = checkpointSchema.parse(await api(path(run) + query));
        if (!snapshot.text.startsWith(state.text)) throw new UncertainRun();
        onChunk?.(snapshot.text.slice(state.text.length));
        state = snapshot;
        if (state.status !== "running") break;
      }
      await readEvents(path(run) + "/events" + query, state.seq, async frames => {
        const next = frames.reduce(consume, state);
        onChunk?.(next.text.slice(state.text.length));
        state = next;
        return next.status !== "running";
      });
    } catch {
      if (tries >= 3) throw new UncertainRun();
      await new Promise(resolve => setTimeout(resolve, 250 * (tries + 1)));
    }
  }
  if (state.status === "cancelled") throw new DOMException("已停止", "AbortError");
  if (state.status !== "succeeded") throw new GatewayError(state.code ?? "upstream", undefined, state.retryAfter);
}

export async function generateChapterCandidate(input: GenerateChapterCandidateInput) {
  if (legacyTest) return legacyGenerate(input);
  const { signal, onChunk, ...data } = input;
  const { run } = await prepareChapter(data);
  const cancel = () => { void cancelRun(run).catch(() => {}); };
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  try { await observe(run, onChunk); }
  finally { signal?.removeEventListener("abort", cancel); }
  return completedCandidate(run);
}
