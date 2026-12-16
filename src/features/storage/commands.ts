import { getRefinementDesk, changeRefinementNote, prepareRefinement, previewRefinement, changeRefinement } from "../production/refinementCommands.ts";
import { prepareChapterReview, getChapterReviews, changeChapterReview } from "../production/chapterReview.ts";
import {getSettingChoices} from "../memory/context.ts";
import {getSettings,changeSettings,saveSettingDocument} from "../memory/settingCommands.ts";
import {getVectorStatus,changeVectors,lookupMemory} from "../memory/hybrid.ts";
import { listMemory, reviewMemory, memoryHistory, searchMemory, manageIndex, extractMemory } from "../memory/commands.ts";
import { setHistoryArchived, endMemoryTask, deleteLegacyRun } from "../production/history.ts";
import { completePlanning } from "../volumePlanning/completePlanning.ts";
import { createProject, listProjects, getProject, updateProject, deleteProject } from "../projects/projectStore.ts";
import { getVolumeRemoval, deleteVolume } from "../workbench/volumeRemoval.ts";
import { createVolume, listVolumes, getVolume, getActiveVolume, updateVolume, setActiveVolume, getVolumeCompletionIssues, beginVolumeClosing, completeVolume, confirmVolumeSummary, reopenVolume } from "../workbench/volumeStore.ts";
import { createChapter, getChapter, getChapterInProject, listChaptersByProject, listChaptersByVolume, deleteChapter, countChaptersByVolume, countChaptersWithMemoryByVolume, clearChapterReview, moveChapterWithinVolume } from "../workbench/chapterStore.ts";
import { getChapterPlan, upsertChapterPlan, deleteChapterPlan } from "../workbench/chapterPlanStore.ts";
import { getChapterGroupByChapterId } from "../workbench/chapterGroupStore.ts";
import { listVersionsByChapter, getVersion, deleteChapterVersion } from "../workbench/chapterVersionStore.ts";
import { buildLocalContextPack } from "../workbench/contextBuilder.ts";
import { saveVolumeSummary } from "../workbench/volumeSummary.ts";
import { createDocument, getDocument, listDocumentsByProject, listDocumentsByVolume, updateDocument, deleteDocument, countUnresolvedThreadsByVolume } from "../documents/documentStore.ts";
import { listStoryFacts, upsertStoryFact, setStoryFactStatus, deleteStoryFact } from "../storyControl/storyFactStore.ts";
import { getVolumePlanningSession, appendVolumePlanningMessage, saveVolumePlanningDraft, clearVolumePlanningSession, changeVolumePlanningSession, adoptVolumePlanningDraft } from "../volumePlanning/volumePlanningStore.ts";
import { saveChapter, restoreVersion, finalizeChapter } from "../production/chapterCommands.ts";
import { adoptChapterCandidate } from "../production/chapterAdoption.ts";
import { preflightChapter, checkPreviousMemory } from "../production/contextPreflight.ts";
import { prepareChapter, getLatestPendingCandidate, getCandidateInProject, rejectChapterCandidate, saveCandidateEdit, listProductionRuns } from "../production/chapterProduction.ts";
import { runChapterMemoryTask, finishUncertainTask, listPostAdoptionTasks } from "../production/postAdoption.ts";
import { finishVerified } from "../production/gatewayRun.ts";
import { listRunsByProject, getRun } from "../ai/aiStore.ts";
import { generateRetrievalPlan, summarizeChapterMemory, generateVolumeSummary, continueVolumePlanningConversation, generateVolumePlanningDraft } from "../ai/aiBusiness.ts";
import { saveDraft, loadDraft, discardDraft } from "../../lib/autoDraft.ts";
import { checkProjectHealth } from "../../lib/healthCheck.ts";
import { projectPackage, manuscriptData } from "./exportProject.ts";
import { importPackage } from "./importProject.ts";
import { listChapterRows, getPack, packDocuments, runningRequests, readRun, completedCandidate } from "./queries.ts";

// The complete HTTP command allowlist. No raw table reads or writes.
export const commands = {
  getSettingChoices, getSettings, changeSettings, saveSettingDocument, getVectorStatus, changeVectors, lookupMemory, listMemory, reviewMemory, memoryHistory, searchMemory, manageIndex, extractMemory,
  completePlanning, setHistoryArchived, endMemoryTask, deleteLegacyRun,
  discardDraft, getVolumeRemoval, deleteVolume, deleteChapterVersion,
  createProject, listProjects, getProject, updateProject, deleteProject, createVolume, listVolumes,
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
  rejectChapterCandidate, saveCandidateEdit, listProductionRuns, runChapterMemoryTask, finishUncertainTask,
  listPostAdoptionTasks, finishVerified, listRunsByProject, getRun, generateRetrievalPlan,
  summarizeChapterMemory, generateVolumeSummary, continueVolumePlanningConversation,
  generateVolumePlanningDraft, saveDraft, loadDraft, checkProjectHealth, projectPackage, manuscriptData,
  importPackage, listChapterRows, getPack, packDocuments, runningRequests, readRun, completedCandidate,
};
