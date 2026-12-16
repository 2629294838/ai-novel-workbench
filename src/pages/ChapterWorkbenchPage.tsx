import UndoInput from "./UndoInput";
import ManuscriptHeading from "./ManuscriptHeading";
import ChapterActions from "./ChapterActions";
import MenuButton from "../components/AppShell/MenuButton";
import { Icon, Stamp } from "../components/AppShell/Art";
import { rememberChapter,useCoverVolume } from "../components/AppShell/book";
import ChapterJump from "./ChapterJump";
import { lazy, Suspense } from "react";
import type { RefineEntry } from "./RefinementPanel";
import { selectedRange, type Range } from "../features/production/refinement";
import { downstreamChapters } from "../features/workbench/chapterStore";
import { ChapterReviewPanel } from "./ChapterReviewPanel";
import { writingBudget } from "../domain/chapterWriting";
import { api } from "../features/ai/gateway";
import { countWords } from "../lib/contentHash";
import type { Finding } from "../features/production/reviewEvidence";
import {SettingPreview,SourceActions} from "./SettingPreview";
import type {Adjustments} from "../features/memory/settings";
import {
  listMemory, listChaptersByProject, listVolumes, listChapterRows, getPack, packDocuments, getActiveVolume, getVolume, clearChapterReview, getChapter, listChaptersByVolume,
  deleteChapterPlan, deleteChapterVersion, getChapterPlan, upsertChapterPlan, buildLocalContextPack, generateRetrievalPlan, summarizeChapterMemory,
  getDocument, listDocumentsByProject, getChapterGroupByChapterId, listVersionsByChapter, loadDraft,
  saveDraft, discardDraft, generateChapterCandidate, getCandidateInProject, getLatestPendingCandidate,
  rejectChapterCandidate, saveCandidateEdit, adoptChapterCandidate, runChapterMemoryTask, listPostAdoptionTasks, legacyTest, liveQuery,
  checkPreviousMemory, preflightChapter, saveChapter, finalizeChapter, restoreVersion,
} from "../features/storage/client";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { inputTokens } from "../shared/gateway";
import { isChapterPlanReady } from "../features/workbench/chapterPlanStore";
import { useAIConfig } from "../features/ai/useAIConfig";
import { AICompletionError, AIError, AIStreamError } from "../features/ai/aiClient";
import type { ChapterPlan, ChapterPlanForm, ContextPack } from "../features/workbench/workbenchTypes";
import { DOCUMENT_PRIORITY_LABELS, DOCUMENT_TYPE_LABELS, type NovelDocument } from "../features/documents/documentTypes";
import type { ChapterVersion } from "../features/workbench/chapterVersionTypes";
import { estimateTokens } from "../lib/estimateTokens";
import { type DraftData } from "../lib/autoDraft";
import { CandidateConflictError } from "../features/production/chapterAdoption";
import type { ChapterCandidate } from "../features/production/productionTypes";
import { hashText } from "../lib/contentHash";
import { studio } from "../features/studio/client";
import { useEditorWrites, useWritingNavigation } from "../features/workbench/useEditorWrites";
import { generateId } from "../lib/id";
import styles from "./ChapterWorkbenchPage.module.css";

const Impact=lazy(()=>import("./studio/Impact"));
const Scenes=lazy(()=>import("./studio/Scenes"));
const RefinementPanel = lazy(() => import("./RefinementPanel").then(module => ({ default: module.RefinementPanel })));

const REASON_LABELS: Record<ChapterVersion["reason"], string> = {
  finalized: "人工定稿",
  conflict: "编辑冲突副本",
  ai_generation: "AI 生成",
  manual_save: "手动保存",
  pre_save: "保存前快照",
  rollback: "回退",
  pre_adoption: "采纳前快照",
  candidate_adoption: "候选稿采纳",
};

function planFields(plan: ChapterPlanForm): ChapterPlanForm {
  const { startState, endState, expectedWordCount, objective, conflict, pointOfView, mustHappen, forbiddenReveals, endingHook, acceptanceCriteria, status } = plan;
  return { startState, endState, expectedWordCount, objective, conflict, pointOfView, mustHappen, forbiddenReveals, endingHook, acceptanceCriteria, status };
}

const EMPTY_CHAPTER_PLAN: ChapterPlanForm = {
  startState: "", endState: "", expectedWordCount: 3000,
  objective: "",
  conflict: "",
  pointOfView: "",
  mustHappen: [],
  forbiddenReveals: [],
  endingHook: "",
  acceptanceCriteria: [],
  status: "draft",
};

const MODE_COPY = {
  fast: {
    label: "快速模式",
    summary: "按目标卷章自动选取已授权设定和已确认记忆。",
  },
  precision: {
    label: "精细模式",
    summary: "先由 AI 制定检索计划，再筛选可用设定和记忆。每次新建计划多一次模型调用。",
  },
} as const;

function parsePlanList(value: string): string[] {
  // 保留尚未输入文字的新行。提交时再由章计划存储层去除空项。
  return value.split("\n");
}

function downloadCopy(content: string, title: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
  link.download = `${title || "编辑副本"}.txt`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export default function ChapterWorkbenchPage() {
  const { projectId } = useParams();
  const [params] = useSearchParams();
  const [reload, setReload] = useState(0);
  return <ChapterEditor key={`${projectId}:${params.toString()}:${reload}`} onDiscard={() => setReload(n => n + 1)} />;
}

function ChapterEditor({ onDiscard }: { onDiscard: () => void }) {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const chapterId = searchParams.get("chapterId") ?? undefined;
  const plannedTarget=chapterId?undefined:searchParams.get("plan")??undefined;
  const candidateQueryId = searchParams.get("candidateId") ?? undefined;
  const { config } = useAIConfig();
  const [tab, setTab] = useState<"正文"|"章计划"|"取材"|"版本">("正文");
  const [chapterNumber,setChapterNumber] = useState<number>();
  const [stamp,showStamp]=useState(()=>{try{return localStorage.getItem("workbench:stamp")!=="0"}catch{return true}});
  const [focused, setFocused] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const [refineAvailable, setRefineAvailable] = useState(false);
  const [refineOpen, setRefineOpen] = useState(false);
  const [refineEntry, setRefineEntry] = useState<{ request: RefineEntry; key: number }>();
  const [range, setRange] = useState<Range>();
  const [composing, setComposing] = useState(false);
  const refineButton = useRef<HTMLButtonElement>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [modern, setModern] = useState(legacyTest);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const originalArea = useRef<HTMLTextAreaElement>(null);
  const candidateArea = useRef<HTMLTextAreaElement>(null);
  const beforeReview = useRef<{area:HTMLTextAreaElement;scroll:number;start:number;end:number}|null>(null);
  useEffect(()=>{
    if (!legacyTest) void api("/v1/health").then(health=>{
      setRefineAvailable(!!(health as {capabilities?:string[]}).capabilities?.includes("chapter_refine"));
      setModern(!!(health as {capabilities?:string[]}).capabilities?.includes("chapter_review"));
    }).catch(()=>{});
  },[]);

  const [userIdea, setUserIdea] = useState("");
  const [mode, setMode] = useState<"fast" | "precision">("fast");
  const [modeHelpOpen, setModeHelpOpen] = useState(false);
  const [contextPack, setContextPack] = useState<ContextPack | null>(null);
  const [contextPackText, setContextPackText] = useState("");
  const [rawContextEdited, setRawContextEdited] = useState(false);
  const [chapterContent, setChapterContent] = useState("");
  const [chapterTitle, setChapterTitle] = useState("");
  const [volumeId, setVolumeId] = useState<string | undefined>();
  const [volumeTitle, setVolumeTitle] = useState("");
  useCoverVolume(volumeTitle);
  const [generating, setGenerating] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const committedHandover=useRef<{content:string;sourceHash?:string}>({content:""});
  const [chapterMemory, setChapterMemory] = useState("");
  const [chapterMemorySourceHash, setChapterMemorySourceHash] = useState<string>();
  const [memoryPending, setMemoryPending] = useState(false);
  const [memoryNotice, setMemoryNotice] = useState("");
  const [removedSectionIds, setRemovedSectionIds] = useState<Set<string>>(new Set());
  const [editMode, setEditMode] = useState<"preview" | "raw">("preview");
  const [sourceDocs, setSourceDocs] = useState<Record<string, NovelDocument>>({});
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  const [loadingChapter, setLoadingChapter] = useState(true);
  const [versions, setVersions] = useState<ChapterVersion[]>([]);
  const [versionPreview, setVersionPreview] = useState<ChapterVersion | null>(null);
  const [progress, setProgress] = useState<{
    count: number; pending: number; memory?: string; closed: boolean;
    next?: string; review?: { id: string; title: string };
  }>();
  const [isFinal, setIsFinal] = useState(false);
  const [chapterRevision, setChapterRevision] = useState(0);
  const [baseText, setBaseText] = useState("");
  const [conflict, setConflict] = useState<{ content: string; revision: number }>();
  const [canonicalContentHash, setCanonicalContentHash] = useState(hashText(""));
  const [candidate, setCandidate] = useState<ChapterCandidate | null>(null);
  const [plannedChapterId, setPlannedChapterId] = useState("");
  const [chapterPlan, setChapterPlan] = useState<ChapterPlan>();
  const [planForm, setPlanForm] = useState<ChapterPlanForm>(EMPTY_CHAPTER_PLAN);
  const [planEdited, setPlanEdited] = useState(false);
  const [savingPlan, setSavingPlan] = useState(false);
  const [reviewStatus, setReviewStatus] = useState<"clear" | "needs_review">("clear");
  const [reviewReasons, setReviewReasons] = useState<string[]>([]);
  const [streamingPreview, setStreamingPreview] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const editorSessionRef = useRef(0);
  const [canonicalTitle, setCanonicalTitle] = useState("");
  const [committing, setCommitting] = useState(false);
  const [manualConfirmed, setManualConfirmed] = useState(false);
  type Preview = Pick<Awaited<ReturnType<typeof preflightChapter>>,"messages"|"mode">;
  const [preview,setPreview] = useState<{ packId:string; text:string; error:string; verified?:Preview }>();
  const matchingPreview = preview && preview.packId===contextPack?.id && preview.text===contextPackText ? preview : undefined;
  const previewError = matchingPreview?.error;
  const verified = matchingPreview?.verified;
  const [recoveries, setRecoveries] = useState<DraftData["recovery"]>([]);
  const draftChanged = useRef(false);
  const drafts = useEditorWrites();
  const edits = useEditorWrites();
  const dirty = memoryPending || hashText(chapterContent) !== canonicalContentHash || chapterTitle !== canonicalTitle;
  const bodyUnsaved = chapterId ? dirty : !!chapterContent.trim();
  const validWords = planForm.expectedWordCount === undefined || (Number.isSafeInteger(planForm.expectedWordCount) &&
    planForm.expectedWordCount > 0 && planForm.expectedWordCount <= 1_000_000);
  const budget = writingBudget(validWords ? planForm.expectedWordCount : undefined,config?.maxTokens);
  const hasAlternative = !!(candidate || streamingPreview);
  const showingCandidate = hasAlternative && !showOriginal;
  const shownText = showingCandidate ? candidate?.content ?? streamingPreview : chapterContent;
  function startRefining(request?: RefineEntry) {
    if (composing || committing) return;
    const area = showingCandidate ? candidateArea.current : originalArea.current;
    if (area) beforeReview.current = {area,scroll:area.scrollTop,start:area.selectionStart,end:area.selectionEnd};
    setReviewOpen(false);
    setTab("正文");
    setRefineEntry(previous => !request && previous ? previous : {
      request: request ?? (range ? {mode:"润色"} : {}), key:(previous?.key ?? 0)+1,
    });
    setRefineOpen(true);
  }
  function closeRefining() {
    const previous = beforeReview.current;
    setRefineOpen(false);
    requestAnimationFrame(()=>{
      if (previous?.area.isConnected) {
        previous.area.setSelectionRange(previous.start, previous.end);
        previous.area.scrollTop=previous.scroll;
      }
      refineButton.current?.focus({preventScroll:true});
    });
  }
  function resetRefining() {
    setRefineOpen(false);
    setRefineEntry(undefined);
    setRange(undefined);
    beforeReview.current=null;
  }
  const selectionEvents = {
    onSelect(event: React.SyntheticEvent<HTMLTextAreaElement>) {
      const {selectionStart:start,selectionEnd:end}=event.currentTarget;
      if (!composing) setRange(start<end ? selectedRange(shownText,start,end) : undefined);
    },
    onCompositionStart(){setComposing(true);setRange(undefined);},
    onCompositionEnd(){setComposing(false);},
    onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
      if (e.altKey && e.code==="KeyE" && !e.nativeEvent.isComposing) {
        e.preventDefault();
        startRefining(range ? {mode:"润色"} : undefined);
      }
    }
  };
  function dismissReview() {
    const previous = beforeReview.current;
    setReviewOpen(false);
    requestAnimationFrame(()=>{
      if (previous && previous.area.isConnected) {
        previous.area.setSelectionRange(previous.start,previous.end);
        previous.area.scrollTop = previous.scroll;
      }
      reviewButton.current?.focus({preventScroll:true});
    });
  }
  useEffect(()=>{
    const escape = (e:KeyboardEvent)=>{
      if(e.key !== "Escape" || modeHelpOpen || e.isComposing || document.querySelector("dialog[open]")) return;
      if(refineOpen) closeRefining();
      else if(reviewOpen) dismissReview();
      else if(range){
        const area=showingCandidate?candidateArea.current:originalArea.current;
        if(area) area.setSelectionRange(area.selectionEnd,area.selectionEnd);
        setRange(undefined);
      } else if(focused) setFocused(false);
    };
    window.addEventListener("keydown",escape);
    return ()=>window.removeEventListener("keydown",escape);
  },[reviewOpen,refineOpen,focused,modeHelpOpen,range,showingCandidate]);

  function toggleReview() {
    setRefineOpen(false);
    if (reviewOpen) { dismissReview(); return; }
    const area = showingCandidate ? candidateArea.current : originalArea.current;
    if (area && tab==="正文") beforeReview.current = {area,scroll:area.scrollTop,start:area.selectionStart,end:area.selectionEnd};
    setTab("正文");
    setReviewOpen(true);
  }
  function locate(item:Pick<Finding,"start"|"end"|"quote">) {
    const area = showingCandidate ? candidateArea.current : originalArea.current;
    if (!area || item.start === undefined || item.end === undefined || !item.quote) return;
    // Browser textareas normalize CRLF from imported manuscripts to LF.
    const start = shownText.slice(0,item.start).replace(/\r\n?/g,"\n").length;
    const quote = item.quote.replace(/\r\n?/g,"\n");
    const end = start + quote.length;
    if (area.value.slice(start,end)!==quote) return;
    if (window.matchMedia("(max-width:1000px)").matches) { setReviewOpen(false); setRefineOpen(false); }
    setRange(selectedRange(shownText,start,end));
    beforeReview.current=null;
    area.focus({preventScroll:true});
    area.setSelectionRange(start,end);
    const mirror = document.createElement("div");
    const css = getComputedStyle(area);
    Object.assign(mirror.style,{position:"fixed",visibility:"hidden",font:css.font,letterSpacing:css.letterSpacing,
      lineHeight:css.lineHeight,padding:css.padding,whiteSpace:"pre-wrap",overflowWrap:"break-word",width:area.clientWidth+"px",
      boxSizing:"border-box",wordBreak:css.wordBreak});
    mirror.textContent=area.value.slice(0,start)+"\u200b";
    document.body.appendChild(mirror);
    area.scrollTop = mirror.clientHeight - parseFloat(css.paddingBottom) - area.clientHeight / 2;
    mirror.remove();
  }
  const planReady = isChapterPlanReady(chapterPlan) && planForm.status !== "draft" &&
    chapterPlan?.title === (chapterTitle.trim() || "未命名章节");
  useWritingNavigation(drafts.state, edits.state, committing);

  const loadEditors = useEffectEvent((draft: DraftData | null, pending?: ChapterCandidate) => {
    drafts.reset(draft?.stamp?.revision);
    edits.reset(pending?.edit?.revision);
    setCandidate(pending ? { ...pending, content: pending.edit?.content ?? pending.content } : null);
  });

  useEffect(() => {
    if (!projectId) return;
    const id = projectId;
    const sessionId = ++editorSessionRef.current;
    const inactive = () => editorSessionRef.current !== sessionId;
    async function bootstrap() {
      const chapter = chapterId ? await getChapter(chapterId) : undefined;
      if (chapterId && chapter?.projectId !== id) throw new Error("章节不存在或不属于当前项目。");
      const allocated=plannedTarget?await getChapterPlan(plannedTarget):undefined;
      if(plannedTarget&&(!allocated||allocated.projectId!==id||await getChapter(plannedTarget)))throw Error("计划已成章或不可用，请从章节列表打开。");
      const volume = allocated?.volumeId?await getVolume(allocated.volumeId):chapter ? (chapter.volumeId ? await getVolume(chapter.volumeId) : undefined) : await getActiveVolume(id);
      const draft = await loadDraft(id, chapterId, volume?.id,plannedTarget);
      const requested = candidateQueryId ? await getCandidateInProject(id, candidateQueryId) : undefined;
      const target = chapterId ?? plannedTarget ?? draft?.targetChapterId ?? (requested?.volumeId === volume?.id ? requested?.targetId : undefined) ?? generateId();
      const [plan, group, pending, memory, history] = await Promise.all([
        getChapterPlan(target),
        chapterId ? getChapterGroupByChapterId(chapterId) : undefined,
        requested?.targetId === target ? requested : getLatestPendingCandidate(id, target),
        chapter?.memoryDocumentId ? getDocument(chapter.memoryDocumentId) : undefined,
        chapterId ? listVersionsByChapter(chapterId) : [],
      ]);
      if (inactive()) return;
      const outdated = draft && (draft.baseRevision !== undefined
        ? draft.baseRevision !== (chapter?.revision ?? 0)
        : chapter && draft.timestamp <= Date.parse(chapter.updatedAt));
      const restored = outdated ? undefined : draft;
      const packId = restored ? restored.contextPackId : undefined;
      const pack = packId ? await getPack(packId) : undefined;
      const docs = pack ? await packDocuments(pack.selectedDocumentIds) : [];
      if (inactive()) return;
      if (draft && outdated && (draft.chapterContent !== chapter?.content || draft.chapterTitle !== chapter?.title)) {
        setError("编辑副本基于旧版，已显示最新正式正文。可另存旧副本核对。");
        setRecoveries([...(draft.recovery ?? []), { ...draft, updatedAt: new Date(draft.timestamp).toISOString() }]);
      } else setRecoveries(draft?.recovery);
      rememberChapter(id,chapterId,plannedTarget);
      setChapterNumber(chapter?.globalNumber);
      setPlannedChapterId(target);
      setChapterTitle(restored?.chapterTitle ?? chapter?.title ?? pending?.title ?? allocated?.title ?? "");
      setCanonicalTitle(chapter?.title ?? "");
      setUserIdea(restored?.userIdea ?? chapter?.userIdea ?? pending?.userIdea ?? allocated?.objective ?? "");
      setChapterContent(restored?.chapterContent ?? chapter?.content ?? "");
      setIsFinal(chapter?.status === "final");
      setChapterRevision(chapter?.revision ?? 0);
      setBaseText(chapter?.content ?? "");
      setCanonicalContentHash(chapter?.contentHash ?? hashText(""));
      setReviewStatus(chapter?.reviewStatus ?? "clear");
      setReviewReasons(chapter?.reviewReasons ?? []);
      setVolumeId(volume?.id);
      setVolumeTitle(volume?.title ?? "");
      if (memory?.projectId===id) committedHandover.current={content:memory.content,sourceHash:memory.sourceRefs?.find(s=>s.sourceId===target)?.contentHash};
      if (restored?.handover) {
        setChapterMemory(restored.handover.content);
        setChapterMemorySourceHash(restored.handover.sourceHash);
        setMemoryPending(true);
      } else if (memory?.projectId === id) {
        setChapterMemory(memory.content);
        setChapterMemorySourceHash(memory.sourceRefs?.find(s => s.sourceType === "chapter" && s.sourceId === target)?.contentHash);
      }
      setChapterPlan(plan);
      if (restored?.pendingPlan && restored.planRevision === plan?.revision) {
        setPlanForm({ ...planFields(restored.pendingPlan), status: "draft" });
        setPlanEdited(true);
      } else if (plan) setPlanForm(planFields(plan));
      setVersions(history);
      setContextPackText(restored?.contextPackText ?? group?.contextPackText ?? "");
      setRemovedSectionIds(new Set(restored?.removedSectionIds ?? group?.removedSectionIds ?? []));
      setRawContextEdited(!!restored?.rawContextEdited);
      if (restored && pack?.projectId === id && pack.guard?.targetId === target &&
          restored.planRevision === plan?.revision && restored.contextHash === hashText(restored.contextPackText)) {
        setContextPack(pack);
        setSourceDocs(Object.fromEntries(docs.flatMap(doc => doc?.projectId === id ? [[doc.id, doc]] : [])));
        if (restored.rawContextEdited) setEditMode("raw");
      }
      if (restored) setDraftSavedAt(restored.timestamp);
      loadEditors(draft, pending);
      setLoadingChapter(false);
    }
    void bootstrap().catch(reason => {
      if (!inactive()) {
        setError(reason.message);
        setLoadingChapter(false);
      }
    });
    return () => { editorSessionRef.current = sessionId + 1; };
  }, [candidateQueryId, chapterId, projectId,plannedTarget]);

  const queueDraft = useEffectEvent(() => {
    if (!projectId || !plannedChapterId || !draftChanged.current) return;
    draftChanged.current = false;
    const draft = {
      chapterId, planned:!!plannedTarget, targetChapterId: plannedChapterId, volumeId, chapterTitle, userIdea, chapterContent,
      handover: memoryPending && chapterMemorySourceHash ? {content:chapterMemory,sourceHash:chapterMemorySourceHash} : undefined,
      contextPackText, contextPackId: contextPack?.id, contextHash: hashText(contextPackText),
      pendingPlan: planEdited ? planFields(planForm) : undefined,
      rawContextEdited, planRevision: chapterPlan?.revision, baseRevision: chapterRevision,
      removedSectionIds: [...removedSectionIds], timestamp: Date.now(),
    };
    drafts.enqueue(async stamp => {
      const revision = await saveDraft(projectId, draft, stamp);
      setDraftSavedAt(draft.timestamp);
      return revision;
    });
  });
  useEffect(() => { queueDraft(); }, [
    chapterContent, chapterTitle, userIdea, contextPack, contextPackText, removedSectionIds, chapterPlan, planForm,
    chapterMemory, chapterMemorySourceHash, memoryPending,
  ]);

  const applyHandover = useEffectEvent((memory: NovelDocument) => {
    const sourceHash = memory.sourceRefs?.find(s => s.sourceType === "chapter" && s.sourceId === chapterId)?.contentHash;
    if (memory.projectId !== projectId || sourceHash !== canonicalContentHash || memory.stale ||
      memory.status === "archived" || memory.type !== "chapter_memory") return;
    committedHandover.current = { content: memory.content, sourceHash };
    if (memoryPending || chapterContent !== baseText) return;
    setChapterMemory(memory.content);
    setChapterMemorySourceHash(sourceHash);
  });

  // 新章采纳后编辑器会重新挂载，刷新页面也应能接收同一任务的结果。
  useEffect(() => {
    if (legacyTest || loadingChapter || !projectId || !chapterId || !chapterRevision) return;
    const subscription = liveQuery(async () => {
      const task = (await listPostAdoptionTasks(projectId, chapterId)).find(t =>
        t.chapterId === chapterId && t.sourceRevision === chapterRevision &&
        t.sourceContentHash === canonicalContentHash && t.automatic);
      if (task && task.status !== "succeeded") return { task };
      // 任务也可能刚好在定稿前完成，已成功的任务保留派发时的修订号。
      const source = await getChapter(chapterId);
      const memory = source?.projectId === projectId && source.revision === chapterRevision && source.memoryDocumentId
        ? await getDocument(source.memoryDocumentId) : undefined;
      return { task, memory };
    }).subscribe(({ task, memory }) => {
      if (task?.status === "running" || task?.status === "pending") {
        setMemoryNotice("正在自动生成章节记忆，可以继续编辑或定稿。");
        return;
      }
      if (memory) applyHandover(memory);
      setMemoryNotice(task && task.status !== "succeeded" ? "章节记忆未完成，请到生成记录核对。" : "");
      subscription.unsubscribe();
    });
    return () => subscription.unsubscribe();
  }, [projectId, chapterId, chapterRevision, canonicalContentHash, loadingChapter]);

  useEffect(() => {
    if (!projectId || !contextPack) return;
    const subscription = liveQuery(async () => {
      try {
        const { messages, mode } = await preflightChapter({
          projectId, chapterId, volumeId, title: chapterTitle, targetId: plannedChapterId, userIdea,
          contextPackId: contextPack.id, contextPackText, removedSectionIds: [...removedSectionIds],
          manualContextConfirmed: manualConfirmed,
        });
        return { error:"", verified:{messages,mode} };
      } catch (error) {
        return { error:error instanceof Error ? error.message : "请重新构建上下文。" };
      }
    }).subscribe(value=>setPreview({...value,packId:contextPack.id,text:contextPackText}));
    return () => subscription.unsubscribe();
  }, [projectId, chapterId, volumeId, chapterTitle, plannedChapterId, userIdea, contextPack,
    contextPackText, removedSectionIds, manualConfirmed]);

  const handleBuildContextPack = async (retrieval?: "full"|"hybrid", adjustments?:Adjustments) => {
    if(contextPack && (rawContextEdited||retrieval&&removedSectionIds.size) && !confirm("重新取证会替换手改的上下文和移除记录，继续吗？"))return;
    if (!projectId || !userIdea.trim()) return;
    const sessionId = editorSessionRef.current;
    const targetProjectId = projectId;
    const targetChapterId = chapterId;
    setError("");
    setStatus(
      retrieval || mode === "fast" ? "正在构建上下文包..." : "正在分析检索计划..."
    );

    try {
      const ctxWindow = config?.contextWindow ?? 128000;
      if (mode === "precision" && config) await checkPreviousMemory(projectId, volumeId, plannedChapterId);
      const retrievalPlan =
        retrieval ? contextPack?.retrievalPlan : mode === "precision" && config
          ? await generateRetrievalPlan(config, projectId, userIdea, plannedChapterId)
          : undefined;
      if (editorSessionRef.current !== sessionId) return;
      const targetChapter = targetChapterId ? await getChapter(targetChapterId) : undefined;
      if (
        editorSessionRef.current !== sessionId ||
        (targetChapter && targetChapter.projectId !== targetProjectId)
      ) {
        return;
      }
      const pack = await buildLocalContextPack(
        projectId,
        volumeId,
        userIdea,
        ctxWindow,
        {
          targetId: plannedChapterId,
          retrievalPlan, retrieval,adjustments:adjustments??(retrieval?contextPack?.memory?.adjustments:undefined),
          reservedOutputTokens: budget.output,
          targetChapterNumber: targetChapter?.volumeNumber,
        }
      );
      if (editorSessionRef.current !== sessionId) return;
      draftChanged.current = true;
      setManualConfirmed(false);
      setContextPack(pack);
      setRemovedSectionIds(new Set());
      setRawContextEdited(false);
      setEditMode("preview");

      setContextPackText(
        pack.sections.map((s) => `## ${s.title}\n${s.content}`).join("\n\n")
      );

      const allSourceIds = pack.sections.flatMap((s) => s.sourceDocumentIds);
      if (allSourceIds.length > 0) {
        const allDocs = await listDocumentsByProject(projectId);
        const docMap: Record<string, NovelDocument> = {};
        for (const doc of allDocs) {
          if (allSourceIds.includes(doc.id)) docMap[doc.id] = doc;
        }
        if (editorSessionRef.current !== sessionId) return;
        setSourceDocs(docMap);
      }
    } catch (e) {
      if (editorSessionRef.current === sessionId) {
        setError(e instanceof Error ? e.message : "构建上下文包失败");
      }
    } finally {
      if (editorSessionRef.current === sessionId) setStatus("");
    }
  };

  const previewLocked=!!status||!!candidate||generating||!userIdea.trim()||userIdea!==contextPack?.userIdea||!planReady;
  const adjustSettings=(edits:Adjustments)=>handleBuildContextPack(contextPack?.memory?.trace?.mode??"full",edits);
  const handleRemoveSection = (sectionId: string) => {
    draftChanged.current = true;
    setManualConfirmed(false);
    const nextRemoved = new Set(removedSectionIds);
    nextRemoved.add(sectionId);
    setRemovedSectionIds(nextRemoved);
    if (contextPack) {
      const remaining = contextPack.sections.filter(
        (section) => !nextRemoved.has(section.id)
      );
      setContextPackText(
        remaining.map((section) => `## ${section.title}\n${section.content}`).join("\n\n")
      );
      setRawContextEdited(false);
    }
  };

  const persistChapterPlan = async (statusOverride?: ChapterPlan["status"]) => {
    if (!projectId) throw new Error("作品不存在");
    const targetId = plannedChapterId || chapterId || generateId();
    if (!plannedChapterId) setPlannedChapterId(targetId);
    const saved = await upsertChapterPlan(
      projectId,
      {
        chapterId: targetId,
        volumeId,
        title: chapterTitle || "未命名章节",
        ...planFields(planForm),
        status: statusOverride ?? planForm.status,
      },
      chapterPlan?.revision ?? 0
    );
    draftChanged.current = true;
    setChapterPlan(saved);
    setPlanEdited(false);
    setPlanForm(planFields(saved));
    return saved;
  };

  const handleConfirmChapterPlan = async () => {
    setSavingPlan(true);
    setError("");
    try {
      const saved = await persistChapterPlan("ready");
      if (!isChapterPlanReady(saved)) {
        throw new Error("确认计划前，请至少填写章节目标、核心冲突、必须发生和结尾钩子。");
      }
      setStatus("章节计划已确认；AI 将把它作为本章不可忽略的执行约束。");
      setTimeout(() => setStatus(""), 3000);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "章节计划保存失败");
    } finally {
      setSavingPlan(false);
    }
  };

  const removePlan = async () => {
    if (!projectId || !window.confirm("清除本章执行计划及未保存的计划修改？正文保留，生成前需要重新确认计划和上下文。")) return;
    setSavingPlan(true);
    setError("");
    try {
      await drafts.flush();
      if (chapterPlan) await deleteChapterPlan(projectId, plannedChapterId, chapterPlan.id, chapterPlan.revision);
      draftChanged.current = true;
      setChapterPlan(undefined);
      setPlanEdited(false);
      setPlanForm(EMPTY_CHAPTER_PLAN);
      setManualConfirmed(false);
      setStatus("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法清除执行计划。");
    } finally { setSavingPlan(false); }
  };

  const handleGenerate = async () => {
    if (!config || !projectId) {
      setError("请先配置 AI 接口");
      return;
    }
    if (!contextPackText && !contextPack) {
      setError("请先生成上下文包");
      return;
    }
    if (!contextPackText.trim()) {
      setError("上下文已被清空；请保留需要的资料或重新构建上下文包。");
      return;
    }
    if (bodyUnsaved || !planReady || !contextPack || (rawContextEdited && !manualConfirmed)) {
      setError("请先确认计划与上下文。");
      return;
    }
    const sessionId = editorSessionRef.current;
    const targetProjectId = projectId;
    const targetChapterId = chapterId;
    setError("");
    setTab("正文");
    resetRefining();
    setShowOriginal(false);
    setGenerating(true);
    setStatus("正在生成章节...");
    abortRef.current = new AbortController();
    setStreamingPreview("");

    try {
      await edits.flush();
      await drafts.flush();
      const generated = await generateChapterCandidate({
        config,previewHash:verified?.messages?hashText(JSON.stringify(verified.messages)):undefined,
        projectId,
        chapterId,
        targetId: plannedChapterId,
        volumeId,
        title: chapterTitle,
        contextPackId: contextPack?.id,
        contextPackText, removedSectionIds: [...removedSectionIds], manualContextConfirmed: manualConfirmed,
        userIdea,
        expectedWordCount: budget.words,
        signal: abortRef.current.signal,
        onChunk: (chunk) => {
          if (editorSessionRef.current === sessionId) {
            setStreamingPreview((previous) => previous + chunk);
          }
        },
      });
      if (
        editorSessionRef.current !== sessionId ||
        projectId !== targetProjectId ||
        chapterId !== targetChapterId
      ) {
        return;
      }
      edits.reset();
      setCandidate(generated);
      setStreamingPreview("");
      if (!chapterId) {
        const url = new URL(window.location.href);
        url.searchParams.set("candidateId", generated.id);
        window.history.replaceState(window.history.state, "", url);
      }
      setStatus("候选稿已生成，请审阅后采纳。");
      setTimeout(() => setStatus(""), 3000);
    } catch (e) {
      if (editorSessionRef.current !== sessionId) return;
      if (e instanceof DOMException && e.name === "AbortError") {
        setStatus("已取消生成，部分输出已保存到运行记录。");
        setTimeout(() => setStatus(""), 3000);
      } else if (e instanceof AIStreamError || e instanceof AICompletionError) {
        setStatus("");
        setStreamingPreview(e.partialText);
        setError(e.message);
      } else {
        setStatus("");
        setError(e instanceof Error ? e.message : "生成章节失败");
      }
    } finally {
      if (editorSessionRef.current === sessionId) {
        setGenerating(false);
        abortRef.current = null;
      }
    }
  };

  const handleAdoptCandidate = async () => {
    if (!projectId || !candidate) return;
    if (candidate.targetId !== plannedChapterId || candidate.volumeId !== volumeId) {
      setError("候选稿属于另一章，已阻止跨章采纳。请回到它所属的章节处理。");
      return;
    }
    if (bodyUnsaved) {
      setError("当前正文有未保存改动，请先保存或恢复后再采纳候选稿。");
      return;
    }
    setError("");
    setStatus("正在采纳候选稿...");
    setCommitting(true);
    const sessionId = editorSessionRef.current;
    const targetProjectId = projectId;
    try {
      if (candidate.revisions?.length) {
        const [chapters, volumes] = await Promise.all([listChaptersByProject(projectId),listVolumes(projectId)]);
        const current = chapters.find(c=>c.id===candidate.targetId);
        const affected = current && current.content!==candidate.content ? downstreamChapters(current,chapters,volumes) : [];
        const impact = affected.length ? "后续 "+affected.length+" 章将标为待复核，包括 "+affected.slice(0,4).map(c=>"《"+c.title+"》").join("、")+"。" : "无后续章节需要标记。";
        if (!confirm("采纳精修候选《"+candidate.title+"》？\n"+(current?"替换正式稿 v"+current.revision+"，旧稿保留在版本历史中。":"将创建正式正文。")+
          "\n"+impact+"\n本章交接需另行处理，本次不会再调用模型。")) return;
      }
      const { chapter, receipt } = await adoptChapterCandidate(projectId, candidate.id, await edits.flush(), await drafts.flush());
      drafts.reset();
      setDraftSavedAt(null);
      setCanonicalTitle(chapter.title);
      setMemoryPending(false);
      if (editorSessionRef.current !== sessionId || projectId !== targetProjectId) return;
      setChapterTitle(chapter.title);
      setChapterContent(chapter.content);
      setUserIdea(chapter.userIdea);
      setVolumeId(chapter.volumeId);
      if (chapter.volumeId) {
        const nextVolume = await getVolume(chapter.volumeId);
        if (editorSessionRef.current === sessionId) setVolumeTitle(nextVolume?.title ?? "");
      }
      if (editorSessionRef.current !== sessionId) return;
      setIsFinal(chapter.status === "final");
      setChapterRevision(chapter.revision);
      setBaseText(chapter.content);
      setCanonicalContentHash(chapter.contentHash);
      setReviewStatus(chapter.reviewStatus ?? "clear");
      setReviewReasons(chapter.reviewReasons ?? []);
      setCandidate(null);
      resetRefining();
      setReviewOpen(false);
      await refreshVersions(chapter.id);
      setCommitting(false);
      if (!chapterId) {
        navigate(`/projects/${projectId}/workbench?chapterId=${chapter.id}`, { replace: true });
      }
      if (candidate.revisions?.length) {
        setStatus("已采纳精修稿，请另行处理本章交接。");
        setTimeout(()=>setStatus(""),3500);
        return;
      }
      const memoryTaskId = receipt.postAdoptionTaskIds?.[0];
      if (!legacyTest && config && memoryTaskId) {
        setStatus("");
        return;
      }
      if (config && memoryTaskId) {
        setStatus("正文已采纳，正在自动生成章节记忆...");
        try {
          const memory = await runChapterMemoryTask(config, projectId, memoryTaskId);
          if (editorSessionRef.current !== sessionId) return;
          setChapterMemory(memory.content);

          setChapterMemorySourceHash(
            memory.sourceRefs?.find(
              (source) => source.sourceType === "chapter" && source.sourceId === chapter.id
            )?.contentHash
          );
          setStatus("候选稿已采纳，章节记忆已更新");
        } catch (postAdoptionError) {
          setError(
            `正文已采纳，但章后记忆失败：${
              postAdoptionError instanceof Error ? postAdoptionError.message : "未知错误"
            }`
          );
          setStatus("正文已采纳，章后任务可稍后重试");
        }
      } else {
        setStatus("候选稿已采纳；章后记忆任务等待 AI 配置后执行");
      }
      setTimeout(() => setStatus(""), 3000);
    } catch (e) {
      if (editorSessionRef.current !== sessionId) return;
      if (e instanceof CandidateConflictError) { resetRefining(); setCandidate(null); }
      setError(
        e instanceof CandidateConflictError
          ? e.message
          : e instanceof Error
            ? e.message
            : "采纳失败"
      );
      setStatus("");
    } finally { setCommitting(false); }
  };

  const handleRejectCandidate = async () => {
    if (!projectId || !candidate) return;
    if (candidate.revisions?.length && !confirm("废弃候选稿及其全部局部修改和批注？正式稿保留，仍可查看原始生成记录。")) return;
    try {
      setCommitting(true);
      await rejectChapterCandidate(projectId, candidate.id, await edits.flush());
      setCandidate(null);
      resetRefining();
      setStreamingPreview("");
      if (!chapterId) {
        const url = new URL(window.location.href);
        url.searchParams.delete("candidateId");
        window.history.replaceState(window.history.state, "", url);
      }
      setStatus("候选稿已废弃，正式正文未改变。");
      setTimeout(() => setStatus(""), 3000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "废弃候选稿失败");
    } finally { setCommitting(false); }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const handleSummarize = async () => {
    if (!config || !projectId || !chapterContent.trim()) return;
    setError("");
    setStatus("正在总结章节记忆...");
    try {
      let globalNumber = 1;
      if (chapterId) {
        const existing = await getChapter(chapterId);
        globalNumber = existing?.globalNumber ?? 1;
      } else if (volumeId) {
        const chapters = await listChaptersByVolume(volumeId);
        globalNumber = chapters.length + 1;
      }
      const memory = await summarizeChapterMemory(
        config,
        projectId,
        chapterContent,
        globalNumber, plannedChapterId
      );
      draftChanged.current=true;
      setChapterMemory(memory);
      setMemoryPending(true);
      // 手工记忆只能绑定本次参与总结的正文哈希；保存时会再次校验，禁止改绑旧记忆。
      setChapterMemorySourceHash(hashText(chapterContent));
    } catch (e) {
      setError(e instanceof AIError ? e.message : "总结记忆失败");
    } finally {
      setStatus("");
    }
  };

  const refreshVersions = async (targetChapterId: string) => {
    const versionList = await listVersionsByChapter(targetChapterId);
    setVersions(versionList);
  };

  const commit = async (action: () => Promise<void>) => {
    setCommitting(true);
    setError("");
    setConflict(undefined);
    try {
      await action();
    } catch (reason) {
      if (reason instanceof Error && "current" in reason && reason.current)
        setConflict(reason.current as { content: string; revision: number });
      setError(reason instanceof Error ? reason.message : "提交失败，请另存副本。");
    } finally {
      setCommitting(false);
    }
  };

  const discardChanges = () => {
    if (!projectId || !draftSavedAt || !window.confirm(chapterId
      ? "丢弃编辑副本并重新载入正式正文？未提交的文字、想法和计划修改会丢失，已保存的执行计划和正式稿保留。"
      : "丢弃新章的编辑副本？未提交的文字、想法和计划修改会丢失。")) return;
    void commit(async () => {
      await edits.flush();
      await discardDraft(projectId, chapterId, volumeId, await drafts.flush(), draftSavedAt,plannedTarget);
      onDiscard();
    });
  };

  const handleSave = () => commit(async () => {
    if (!projectId) return;
    if (memoryPending && chapterMemorySourceHash !== hashText(chapterContent))
      throw new Error("交接对应旧稿，请重新核对或取消手写交接。");
    const chapter = await saveChapter({
      projectId, targetId: plannedChapterId, expectedRevision: chapterRevision, volumeId,
      title: chapterTitle, content: chapterContent, userIdea,
      contextPackId: contextPack?.id, contextPackText, removedSectionIds: [...removedSectionIds],
      draftRevision: await drafts.flush(),
      pendingPlan: planEdited ? planFields(planForm) : undefined, planRevision: chapterPlan?.revision,
      memory: memoryPending && chapterMemorySourceHash ? { content: chapterMemory, sourceHash: chapterMemorySourceHash } : undefined,
    });
    drafts.reset();
    setDraftSavedAt(null);
    if (memoryPending) committedHandover.current={content:chapterMemory,sourceHash:chapterMemorySourceHash};
    setMemoryPending(false);
    setChapterTitle(chapter.title);
    setCanonicalTitle(chapter.title);
    setIsFinal(chapter.status === "final");
    setChapterRevision(chapter.revision);
    setBaseText(chapter.content);
    setCanonicalContentHash(chapter.contentHash);
    setReviewStatus(chapter.reviewStatus ?? "clear");
    setReviewReasons(chapter.reviewReasons ?? []);
    if (planEdited) {
      setChapterPlan(await getChapterPlan(chapter.id));
      setPlanEdited(false);
    }
    await refreshVersions(chapter.id);
    if (!chapterId) navigate(`/projects/${projectId}/workbench?chapterId=${chapter.id}`, { replace: true });
  });

  const handleRollback = (version: ChapterVersion) => commit(async () => {
    if (!chapterId || !projectId) return;
    if (dirty || planEdited) throw new Error("请先保存当前修改再回退。");
    const chapter = await restoreVersion(projectId, chapterId, version.id, chapterRevision, await drafts.flush());
    drafts.reset();
    setDraftSavedAt(null);
    setChapterContent(chapter.content);
    setChapterTitle(chapter.title);
    setCanonicalTitle(chapter.title);
    setIsFinal(chapter.status === "final");
    setChapterRevision(chapter.revision);
    setBaseText(chapter.content);
    setCanonicalContentHash(chapter.contentHash);
    setReviewStatus(chapter.reviewStatus ?? "clear");
    setReviewReasons(chapter.reviewReasons ?? []);
    setMemoryPending(false);
    await refreshVersions(chapterId);
    setTab("正文");
    setShowOriginal(!!candidate);
    resetRefining();
    setStatus("已回退，回退前正文保留在版本历史中。");
    setTimeout(() => setStatus(""), 3000);
  });

  useEffect(() => {
    if (legacyTest || !projectId || !chapterId || !isFinal) return;
    let done = false;
    const update = async () => {
      const [ledger, rows, vol] = await Promise.all([
        listMemory(projectId), listChapterRows(projectId), volumeId ? getVolume(volumeId) : undefined,
      ]);
      const facts = ledger.facts.filter(f => f.sourceId === chapterId && !f.issue && !f.stale);
      const current = rows.find(c => c.id === chapterId);
      const next = current && rows.find(c => c.volumeId === current.volumeId && c.volumeNumber === current.volumeNumber + 1);
      if (!done) setProgress({
        count: facts.filter(f => f.status === "confirmed").length,
        pending: facts.filter(f => f.status === "pending" || f.status === "conflict").length,
        memory: current?.memory, closed: !!vol && !["active", "planned"].includes(vol.status),
        next: next?.id, review: rows.find(c => c.reviewStatus === "needs_review"),
      });
    };
    const refresh = () => {void update().catch(() => { if (!done) setProgress(undefined); });};
    refresh();
    window.addEventListener("focus", refresh);
    return () => { done = true; window.removeEventListener("focus", refresh); };
  }, [projectId, chapterId, volumeId, isFinal, chapterRevision, memoryNotice, chapterMemorySourceHash, reviewStatus]);

  const handleMarkFinal = () => commit(async () => {
    if (!projectId || !chapterId || !planReady) return;
    await drafts.flush();
    const { chapter, plan } = await finalizeChapter(projectId, chapterId, {
      revision: chapterRevision, content: chapterContent, title: chapterTitle,
      planRevision: chapterPlan?.revision, review: reviewStatus === "needs_review",
    });
    setIsFinal(chapter.status === "final");
    setChapterRevision(chapter.revision);
    setChapterPlan(plan);
    setPlanForm(planFields(plan));
    await refreshVersions(chapterId);
    setStatus(`已人工定稿 · 正文 v${chapter.revision} · 计划 v${plan.revision}`);
    setTimeout(() => setStatus(""), 3000);
  });

  const handleAcknowledgeReview = async () => {
    if (!chapterId) return;
    try {
      await clearChapterReview(chapterId, chapterRevision, reviewReasons);
      setReviewStatus("clear");
      setReviewReasons([]);
      setStatus("已确认复核；章节可继续修改或定稿。");
      setTimeout(() => setStatus(""), 3000);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "确认复核失败");
    }
  };

  const visibleSections =
    contextPack?.sections.filter((s) => !removedSectionIds.has(s.id)) ?? [];
  const tokenEstimate = estimateTokens(contextPackText);
  const contextWindow = contextPack?.tokenBudget ?? config?.contextWindow ?? 128000;
  const finalRequestEstimate = verified?.messages ? inputTokens(verified.messages) : 0;
  const exceedsFinalBudget = Boolean(
    config?.contextWindow &&
      finalRequestEstimate + budget.output + (contextPack?.memory?.budget.safety ?? 0) > config.contextWindow
  );

  if (loadingChapter) {
    return <div className={styles.page}>加载章节中...</div>;
  }

  if (!plannedChapterId || !projectId) return <div role="alert"><MenuButton/>{error} <Link to={"/projects/"+projectId+"/chapters"}>查看已有章节</Link></div>;
  const titleField=(
          <input
            aria-label="章节标题" title={chapterTitle} className={styles.titleInput}
            placeholder="章节标题（可选）"
            value={chapterTitle}
            onChange={(e) => { draftChanged.current = true; setChapterTitle(e.target.value); }}
          />
  );
  const words=countWords(shownText);
  return (
    <div className={styles.page} data-focus={focused}>
      <div className={styles.topBar}>
        {!focused && <MenuButton/>}
        <ChapterJump p={projectId} volumeId={volumeId} volume={volumeTitle} number={chapterNumber}
          current={chapterId} plan={plannedTarget} disabled={committing || savingPlan || composing}/>
        {tab!=="正文"?titleField:<UndoInput area={showingCandidate?candidateArea:originalArea} disabled={composing||generating||committing||savingPlan}/>}
        <button className={styles.textBtn} aria-label={focused?"退出专注":"专注"} title={focused?"退出专注":"专注"} aria-pressed={focused} onClick={()=>{
          setTab("正文"); setReviewOpen(false); setRefineOpen(false); setFocused(!focused);
        }}><Icon name="focus"/><span>{focused ? "退出专注" : "专注"}</span></button>
        <button ref={reviewButton} className={styles.reviewToggle} aria-expanded={reviewOpen}
          onClick={toggleReview}><Icon name="audit"/>本章审稿</button>
      </div>
      <nav className={styles.tabs} aria-label="章节工作区">
        {(["正文","章计划","取材","版本"] as const).map(name=><button key={name} aria-pressed={tab===name}
          onClick={()=>{setTab(name); if(name!=="正文") { setReviewOpen(false); setRefineOpen(false); }}}>{name}</button>)}
        {hasAlternative && <button className={styles.switchDraft} onClick={()=>{
          setShowOriginal(!showOriginal);setTab("正文"); setReviewOpen(false); resetRefining();
        }}>{showingCandidate?"查看正式稿":"查看候选稿"}</button>}
        <span className={styles.statusIndicator}>
          {config ? (
            <span className={styles.connected}>AI 已配置</span>
          ) : (
            <span className={styles.disconnected}>AI 未配置</span>
          )}
        </span>
        <button ref={refineButton} className={styles.refineLink} aria-expanded={refineOpen}
          title="选中文字后按 Alt + E" aria-keyshortcuts="Alt+E" disabled={composing || committing}
          onClick={()=>refineOpen?closeRefining():startRefining()}><Icon name="spark"/>局部精修</button>
      </nav>
      {reviewStatus === "needs_review" && (
        <div className={styles.reviewNotice} role="status">
          <div>
            <strong>本章需要复核</strong>
            <span>{reviewReasons.join("；") || "上游创作内容已变化。"}</span>
          </div>
          {chapterId && (
            <button type="button" className={styles.reviewButton} onClick={handleAcknowledgeReview}>
              我已复核
            </button>
          )}
        </div>
      )}

      {(drafts.error || edits.error || (error && (dirty || candidate))) && <div className={styles.reviewNotice} role="alert">
        {drafts.error || edits.error || "可先另存当前文字。"}
        {drafts.error && <button onClick={drafts.retry}>重试保存编辑副本</button>}
        {edits.error && <button onClick={edits.retry}>重试保存候选修改</button>}
        <button onClick={() => downloadCopy([chapterTitle, userIdea, chapterContent, contextPackText].join("\n\n"), chapterTitle)}>另存编辑副本</button>
        {candidate && <button onClick={() => downloadCopy(candidate.content, "候选稿")}>另存候选稿</button>}
      </div>}
      {conflict && <details open className={styles.conflict}>
        <summary>正式正文已更新，请对照后另存本页修改</summary>
        <div>
          <label>打开时 · v{chapterRevision}<textarea readOnly value={baseText} /></label>
          <label>最新正式稿 · v{conflict.revision}<textarea readOnly value={conflict.content} /></label>
          <label>本页编辑稿<textarea readOnly value={chapterContent} /></label>
        </div>
      </details>}
      {recoveries?.map((r, i) => <button key={i} onClick={() => downloadCopy(r.chapterContent, r.chapterTitle)}>另存冲突副本 {r.updatedAt}</button>)}
      <div className={styles.workbench}>
      <div className={styles.mainPane} inert={committing || savingPlan}>
        <div hidden={tab!=="章计划" && tab!=="取材"} className={styles.inputPanel}>
          {tab==="取材" && <>
          <h2>检索深度</h2>
          <div className={styles.modeControl}>
            <div className={styles.modeToggle} role="group" aria-label="上下文检索模式">
              <button
                type="button"
                className={mode === "fast" ? styles.modeActive : styles.modeBtn}
                onClick={() => setMode("fast")}
                aria-pressed={mode === "fast"}
              >
                快速模式
              </button>
              <button
                type="button"
                className={mode === "precision" ? styles.modeActive : styles.modeBtn}
                onClick={() => setMode("precision")}
                aria-pressed={mode === "precision"}
              >
                精细模式
              </button>
            </div>
            <button
              className={styles.modeHelpButton}
              type="button"
              onClick={() => setModeHelpOpen(true)}
              aria-label="查看快速模式与精细模式的区别"
              aria-haspopup="dialog"
              title="模式说明"
            >
              ?
            </button>
          </div>
          <p className={styles.modeHint} aria-live="polite">
            <strong>{MODE_COPY[mode].label}</strong>
            {MODE_COPY[mode].summary}
          </p>
          {mode === "precision" && !config && (
            <p className={styles.modeFallbackHint}>尚未配置 AI，构建时会暂按本地检索执行。</p>
          )}
          {modeHelpOpen && (
            <ModeGuideDialog onClose={() => setModeHelpOpen(false)} />
          )}
          </>}
          <div className={styles.ideaSection}>
          <label className={styles.ideaLabel} htmlFor="chapter-idea">本章想法</label>
          <textarea
            id="chapter-idea" className={styles.ideaInput}
            placeholder="输入本章想法..."
            value={userIdea}
            onChange={(e) => { draftChanged.current = true; setUserIdea(e.target.value); }}
          />
          </div>
          <div hidden={tab!=="章计划"} className={styles.planLayout}>
          <details className={styles.planCard} open onChangeCapture={() => {
            draftChanged.current = true;
            setPlanEdited(true);
          }}>
            <summary>
              <span>本章执行计划</span>
              <small>
                {planReady ? "已确认 · 将随候选稿冻结" : "待确认"}
              </small>
            </summary>
            <p>先锁定本章要完成什么，再让 AI 写正文。手工写作不受此限制。</p>
            {!modern && <p role="alert">请重启本机服务以启用新版章计划、正文指导和审稿。仍可手写保存。</p>}
            <div className={styles.fields} inert={!modern}>
            <label>开场状态
              <textarea rows={2} value={planForm.startState ?? ""} placeholder="本章开始前，人物在哪里、知道什么"
                onChange={e=>setPlanForm({...planForm,startState:e.target.value,status:"draft"})}/>
            </label>
            <label>结束状态
              <textarea rows={2} value={planForm.endState ?? ""} placeholder="最后一幕之后，应留下什么变化"
                onChange={e=>setPlanForm({...planForm,endState:e.target.value,status:"draft"})}/>
            </label>
            <label>
              章节目标
              <textarea
                value={planForm.objective}
                rows={2}
                onChange={(event) =>
                  setPlanForm((current) => ({ ...current, objective: event.target.value, status: "draft" }))
                }
                placeholder="本章结束时，人物或剧情必须发生什么变化？"
              />
            </label>
            <label>
              核心冲突
              <textarea
                value={planForm.conflict}
                rows={2}
                onChange={(event) =>
                  setPlanForm((current) => ({ ...current, conflict: event.target.value, status: "draft" }))
                }
                placeholder="双方诉求、阻碍与代价"
              />
            </label>
            <label>
              叙事视角
              <input
                value={planForm.pointOfView}
                onChange={(event) =>
                  setPlanForm((current) => ({ ...current, pointOfView: event.target.value, status: "draft" }))
                }
                placeholder="如：沈砚第三人称限知"
              />
            </label>
            <label>
              必须发生
              <textarea
                value={planForm.mustHappen.join("\n")}
                rows={3}
                onChange={(event) =>
                  setPlanForm((current) => ({
                    ...current,
                    mustHappen: parsePlanList(event.target.value),
                    status: "draft",
                  }))
                }
                placeholder="每行一项：必须推进的事件、选择或信息"
              />
            </label>
            <label>
              禁止提前揭示
              <textarea
                value={planForm.forbiddenReveals.join("\n")}
                rows={2}
                onChange={(event) =>
                  setPlanForm((current) => ({
                    ...current,
                    forbiddenReveals: parsePlanList(event.target.value),
                    status: "draft",
                  }))
                }
                placeholder="每行一项；可留空"
              />
            </label>
            <label>
              结尾钩子
              <input
                value={planForm.endingHook}
                onChange={(event) =>
                  setPlanForm((current) => ({ ...current, endingHook: event.target.value, status: "draft" }))
                }
                placeholder="下一章必须想继续看的问题或转折"
              />
            </label>
            <label>
              验收标准
              <textarea
                value={planForm.acceptanceCriteria.join("\n")}
                rows={2}
                onChange={(event) =>
                  setPlanForm((current) => ({
                    ...current,
                    acceptanceCriteria: parsePlanList(event.target.value),
                    status: "draft",
                  }))
                }
                placeholder="每行一项；采纳前用于人工检查"
              />
            </label>
            </div>
            <button
              type="button"
              className={styles.planConfirmBtn}
              onClick={handleConfirmChapterPlan}
              disabled={!modern || !validWords || savingPlan || !!status}
            >
              {savingPlan ? "保存中…" : "确认计划并用于生成"}
            </button>
            {(chapterPlan || planEdited) && <button className={styles.removeButton} type="button"
              disabled={savingPlan || generating || committing} onClick={removePlan}>
              {chapterPlan ? "删除本章计划" : "清空计划草稿"}
            </button>}
          </details>
          <aside className={styles.options}>
            <h3>生成选项</h3>
            <div className={styles.fields} inert={!modern} onChangeCapture={()=>{draftChanged.current=true;setPlanEdited(true)}}>
            <label>目标字数
              <input type="number" min="1" max="1000000" placeholder="默认 3000"
                value={planForm.expectedWordCount ?? ""}
                onChange={e=>setPlanForm({...planForm,expectedWordCount:e.target.value ? Number(e.target.value) : undefined,status:"draft"})}/>
            </label>
            <div className={styles.outputInfo}>预计预留 {budget.output} Token
              {!validWords && <p role="alert">请输入 1 至 1000000 的整数，留空沿用 3000 字。</p>}
              {budget.limited && <p>预设上限偏低，可能提前结束。建议调至 {budget.recommended} Token 或缩小目标。</p>}
            </div>
            </div>
            <h4>检索深度</h4>
            <p>{mode==="precision"&&config?"精细模式 · 新建检索计划额外调用 1 次":"快速检索 · 本地完成"}</p>
            <p>在取材页调整检索模式。生成正文调用 1 次。</p>
            <h4>场景细纲</h4>
            {(!planReady || planEdited || legacyTest) && <p>确认计划后可先排场景。手排免费，AI 排场景额外调用 1 次。</p>}
          {tab==="章计划" && planReady && !planEdited && !legacyTest && <Suspense fallback={null}><Scenes key={plannedChapterId} p={projectId} target={plannedChapterId}/></Suspense>}
          {tab==="章计划" && planReady && <button className={styles.primaryBtn} onClick={()=>setTab("取材")}>前往取材 →</button>}
          </aside></div>
          <button hidden={tab!=="取材"}
            className={styles.primaryBtn}
            onClick={()=>handleBuildContextPack()}
            disabled={!userIdea.trim() || !!status || !!candidate}
          >
            生成上下文包
          </button>
          <div hidden={tab!=="取材"} className={styles.contextPanel}>
          {config && <p className={styles.outputInfo}>{config.model} · 正文 1 次调用 · 目标 {budget.words} 字
            {budget.limited && " · 输出上限偏低，建议调整模型参数或目标字数"}</p>}
          {contextPack ? (
            <>
              <div className={styles.tokenBudget}>
                <div className={styles.tokenLabel}>
                  资料预算: ~{tokenEstimate} / {contextWindow}
                </div>
                <div className={styles.tokenBar}>
                  <div
                    className={`${styles.tokenFill} ${
                      tokenEstimate > contextWindow
                        ? styles.tokenWarning
                        : ""
                    }`}
                    style={{
                      width: `${Math.min(
                        (tokenEstimate / contextWindow) * 100,
                        100
                      )}%`,
                    }}
                  />
                </div>
              </div>
              {verified?.messages && <details className={styles.finalPrompt}>
                <summary>查看实际模型消息 · {{opening:"全书开篇",continuation:"续章",revision:"回改"}[verified.mode]}</summary>
                {verified.messages.map((m,i)=><pre key={i}>{m.content}</pre>)}
              </details>}
              {config?.contextWindow && verified?.messages && (
                <div
                  className={
                    exceedsFinalBudget ? styles.blockingWarning : styles.matchReasons
                  }
                >
                  最终请求预估：~{finalRequestEstimate} 输入 + {budget.output} 输出预留 / {config.contextWindow}
                  {exceedsFinalBudget ? "，加上安全余量已超限，请调整取材或预设。" : " Token"}
                </div>
              )}
              {contextPack.memory && <details open className={styles.matchReasons}>
                <summary>写下一章 · {contextPack.memory.pov || "公开视角"} · 取舍依据</summary>
                {contextPack.memory.trace && <div>
                  <p>{contextPack.memory.trace.mode==="hybrid"?"混合检索 · "+contextPack.memory.trace.elapsedMs+" ms · 索引 "+contextPack.memory.trace.generation?.slice(0,8):"仅全文与结构化记忆"}
                    {contextPack.memory.trace.reason&&" · "+contextPack.memory.trace.reason}</p>
                  {contextPack.memory.trace.mode==="hybrid"&&<>
                    <p>相较仅全文，增加 {contextPack.memory.trace.added.length} 条，移出 {contextPack.memory.trace.removed.length} 条。语义命中请核对原文。</p>
                    {contextPack.memory.trace.removed.filter(id=>!id.startsWith("s:")).map((id,i)=><Link key={id} to={`/projects/${projectId}/memory?fact=${id}`}>移出的证据 {i+1} ↗ </Link>)}
                  </>}
                  <button type="button" className={styles.modeBtn}
                    disabled={!!status||!!candidate||generating||!userIdea.trim()||userIdea!==contextPack.userIdea}
                    onClick={()=>handleBuildContextPack(contextPack.memory!.trace!.mode==="hybrid"?"full":"hybrid")}>
                    {contextPack.memory.trace.mode==="hybrid"?"切回仅全文":"尝试混合检索"}
                  </button>
                </div>}
                <p>输出 {contextPack.memory.budget.output} · 输入与包装 {contextPack.memory.budget.overhead} · 安全余量 {contextPack.memory.budget.safety}</p>
                {contextPack.memory.selections.map(s=>s.factId && !removedSectionIds.has(s.sectionId) &&
                  <p key={s.sectionId}><Link to={`/projects/${projectId}/memory?fact=${s.factId}`}>
                    {contextPack.memory?.trace?.added.includes(s.factId)?"新增 · ":""}{s.reason} · {s.paragraph} · 证据修订 {s.revision} ↗</Link></p>)}
                <SettingPreview pack={contextPack} key={contextPack.id} disabled={previewLocked} update={adjustSettings}/>
                <p><Link to={`/projects/${projectId}/memory`}>记忆查证</Link></p>
              </details>}
              {contextPack.warnings.map((warning, index) => (
                <div key={index} className={styles.warning}>
                  {warning}
                </div>
              ))}
              {contextPack.blockingWarnings.map((warning, index) => (
                <div key={`blocking-${index}`} className={styles.blockingWarning}>
                  {warning}
                </div>
              ))}
              {previewError && !contextPack.blockingWarnings.includes(previewError) &&
                <div className={styles.blockingWarning}>{previewError}</div>}
              {rawContextEdited && <label>
                <input type="checkbox" checked={manualConfirmed} onChange={e => setManualConfirmed(e.target.checked)} />
                已核对手改原文，确认本次发送
              </label>}
              <div className={styles.sections}>
                {visibleSections.map((section,i) => {
                  const selection=contextPack.memory?.selections.find(s=>s.sectionId===section.id);
                  const group=(title:string)=>title==="本章执行计划"||title.startsWith("写作约束")?"写作约束":title.startsWith("相关设定")?"相关设定":"已发生剧情";
                  const heading=contextPack.memory&&(!i||group(visibleSections[i-1].title)!==group(section.title));
                  const sourceDoc = section.sourceDocumentIds[0]
                    ? sourceDocs[section.sourceDocumentIds[0]]
                    : undefined;
                  const isCurrentVolume = sourceDoc?.volumeId === volumeId;
                  return (
                    <div key={section.id} className={styles.section}>
                      {heading&&<h4>{group(section.title)}</h4>}
                      <div className={styles.sectionHeader}>
                        <span className={styles.sectionTitle}>{section.title}</span>
                        <div className={styles.sectionBadges}>
                          <span className={styles.sectionPriority}>
                            {DOCUMENT_PRIORITY_LABELS[section.priority]}
                          </span>
                          {sourceDoc && (
                            <span className={styles.sectionType}>
                              {DOCUMENT_TYPE_LABELS[sourceDoc.type]}
                            </span>
                          )}
                          {sourceDoc?.volumeId ? (
                            isCurrentVolume ? (
                              <span className={styles.currentVolume}>本卷</span>
                            ) : (
                              <span className={styles.historicalVolume}>历史卷</span>
                            )
                          ) : (
                            <span className={styles.globalScope}>
                              {selection?.settingKey?selection.scope:section.title === "本卷正式计划" ? "本卷计划" : "全局"}
                            </span>
                          )}
                          {!selection?.settingKey&&<button
                            className={styles.removeSectionBtn}
                            disabled={rawContextEdited || contextPack.memory?.selections.some(s=>s.sectionId===section.id && s.required)}
                            onClick={() => handleRemoveSection(section.id)}
                            title="移除此节"
                          >
                            ✕
                          </button>}
                        </div>
                      </div>
                      {section.matchReasons && section.matchReasons.length > 0 && (
                        <div className={styles.matchReasons}>
                          {section.matchReasons.map((reason) => (
                            <span key={reason}>{reason}</span>
                          ))}
                        </div>
                      )}
                      {selection?.settingKey&&<SourceActions pack={contextPack} item={selection} disabled={previewLocked} update={adjustSettings}/>}
                      <div className={styles.sectionContent}>
                        {section.content.slice(0, 200)}
                        {section.content.length > 200 && <details><summary>展开余下 {section.content.length-200} 字</summary>{section.content.slice(200)}</details>}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className={styles.contextModeToggle}>
                <button
                  className={
                    editMode === "preview" ? styles.modeActive : styles.modeBtn
                  }
                  onClick={() => setEditMode("preview")}
                >
                  预览
                </button>
                <button
                  className={
                    editMode === "raw" ? styles.modeActive : styles.modeBtn
                  }
                  onClick={() => setEditMode("raw")}
                >
                  编辑原文
                </button>
              </div>
              {editMode === "raw" && (
                <textarea
                  className={styles.rawEditor}
                  value={contextPackText}
                  onChange={(e) => {
                    draftChanged.current = true;
                    setManualConfirmed(false);
                    setRawContextEdited(true);
                    setContextPackText(e.target.value);
                  }}
                />
              )}
            </>
          ) : (
            <div className={styles.placeholder}>
              {contextPackText ? <>旧上下文仅供阅读，请重新构建。<textarea readOnly value={contextPackText} /></> :
                "输入本章想法后点击「生成上下文包」"}
            </div>
          )}
        </div>

        </div>
        <div hidden={tab!=="正文"} data-manuscript="" className={styles.editorPanel}>
          {isFinal&&chapterId&&shownText!==baseText&&!legacyTest&&<Suspense fallback={null}><Impact p={projectId} target={chapterId} after={shownText}/></Suspense>}
          {range && !composing && !generating && !reviewOpen && <div role="group" aria-label="选区操作" className={styles.selectionTools}>
            {(["润色","扩写","精简","插写","转对白"] as const).map(mode=>
              <button key={mode} onClick={()=>startRefining({mode})}>{mode}</button>)}
            <button onClick={()=>startRefining({note:true})}>批注</button>
          </div>}
          <div className={styles.paper}>
          <ManuscriptHeading area={showingCandidate?candidateArea:originalArea}>
            <div>
              <small>{volumeTitle || "未分卷"}{!chapterId && !planReady && !showingCandidate ? "　·　可直接手写，也可先填写章计划" : ""}</small>
              {tab==="正文" && titleField}
            </div>
            <button className={styles.postmark} title={stamp?"隐藏章首插图":"显示章首插图"}
              aria-label={stamp?"隐藏章首插图":"显示章首插图"} aria-pressed={stamp}
              onClick={()=>{
                showStamp(!stamp);
                try{localStorage.setItem("workbench:stamp",stamp?"0":"1")}catch{ /* optional preference */ }
              }}>{stamp?<Stamp number={chapterNumber}/>:<Icon name="eye"/>}</button>
          </ManuscriptHeading>
          {(candidate || streamingPreview) && (
            <div hidden={!showingCandidate} className={styles.candidatePanel}>
              <textarea
                ref={candidateArea} {...selectionEvents} className={styles.candidateArea}
                value={candidate?.content ?? streamingPreview}
                readOnly={!candidate}
                onChange={(event) => {
                  if (!projectId || !candidate) return;
                  setRange(undefined);
                  const content = event.target.value;
                  setCandidate({ ...candidate, content });
                  edits.enqueue(stamp => saveCandidateEdit(projectId, candidate.id, content, stamp));
                }}
                aria-label="可编辑的 AI 候选稿"
              />
              {bodyUnsaved && (
                <div className={styles.candidateConflictHint}>
                  正式正文有未保存改动，保存或恢复后才能采纳。
                </div>
              )}
            </div>
          )}
          <textarea
            ref={originalArea} {...selectionEvents} hidden={showingCandidate} className={styles.editorArea}
            placeholder="章节正文将在这里生成，也可以直接手动编写..."
            value={chapterContent}
            onChange={(e) => { setRange(undefined); draftChanged.current = true; setChapterContent(e.target.value); }}
          />
          </div>
      {!showingCandidate && isFinal && chapterId && !dirty && <section className={styles.nextSteps} aria-label="定稿后续">
        <strong>本章已定稿</strong>
        <span>{progress?.memory === "valid" ? "本章已有有效交接。" : memoryNotice ? "交接进度见下方。" : "请在下方补充本章交接，或先继续创作。"}</span>
        {progress && <div>本章事实已核准 {progress.count} 条，待确认或有冲突 {progress.pending} 条。
          {progress.closed && "当前卷已结卷或已进入结卷检查，请前往卷管理。"}
          {progress.review && <Link to={`/projects/${projectId}/workbench?chapterId=${progress.review.id}`}>复核《{progress.review.title}》</Link>}
        </div>}
        <nav>
          {!progress?.closed && <Link to={`/projects/${projectId}/workbench` + (progress?.next ? "?chapterId=" + progress.next : "")}>续写下一章</Link>}
          <Link to={`/projects/${projectId}/memory?chapter=${chapterId}`}>查证本章记忆</Link>
          <Link to={`/projects/${projectId}/assistant`}>讨论后续情节</Link>
          <Link to={`/projects/${projectId}/volumes?volume=${volumeId ?? ""}`}>前往本卷检查结卷条件</Link>
        </nav>
      </section>}
      {memoryNotice && <p role="status">{memoryNotice} <Link to={`/projects/${projectId}/runs`}>查看生成记录</Link></p>}
      <details hidden={showingCandidate} className={styles.memoryPanel}>
        <summary>手写章节交接 · 可离线填写</summary>
        <p>随正文保存。需要提供给续写模型的内容，请在记忆查证中登记并确认可见范围。</p>
        <textarea className={styles.rawEditor} placeholder="上章最后的动作、人物所知、下一章要处理的线索"
          value={chapterMemory} onChange={e=>{
            draftChanged.current=true;setChapterMemory(e.target.value);setMemoryPending(!!e.target.value.trim());setChapterMemorySourceHash(hashText(chapterContent));
          }}/>
        {memoryPending && <button type="button" onClick={()=>{draftChanged.current=true;setChapterMemory(committedHandover.current.content);
          setChapterMemorySourceHash(committedHandover.current.sourceHash);setMemoryPending(false);}}>取消手写交接</button>}
        <Link to={`/projects/${projectId}/memory?chapter=${plannedChapterId}`}>打开记忆查证</Link>
      </details>
      {!showingCandidate && chapterMemory && (
        <div className={styles.memoryPanel}>
          <h3>章节记忆{chapterMemorySourceHash !== hashText(chapterContent) ? "（旧稿）" : memoryPending ? "（随正文保存）" : ""}</h3>
          <div className={styles.memoryContent}>{chapterMemory}</div>
        </div>
      )}

        </div>
        <div hidden={tab!=="版本"} className={styles.history}>
          <h3>本章版本</h3>
          <p>{chapterId ? "正式正文 v"+chapterRevision : "尚未保存正式正文"}{candidate ? " · 有待处理候选" : ""}</p>
          {candidate && <button className={styles.secondaryBtn} onClick={()=>{resetRefining();setShowOriginal(false);setTab("正文");}}>打开候选稿</button>}
          <button className={styles.secondaryBtn} onClick={()=>{resetRefining();setShowOriginal(true);setTab("正文");}}>打开正式稿</button>
      {chapterId && (
        <details open className={styles.memoryPanel}>
          <summary>版本历史（{versions.length} 条）</summary>
          <div className={styles.memoryContent}>
            {versions.length === 0 ? (
              <div>还没有版本记录</div>
            ) : (
              versions.map((version) => (
                <div key={version.id} className={styles.section}>
                  <div className={styles.sectionHeader}>
                    <span className={styles.sectionTitle}>
                      {REASON_LABELS[version.reason]} {version.chapterRevision && `正文 v${version.chapterRevision}`} {version.planRevision && `· 计划 v${version.planRevision}`}
                    </span>
                    <span className={styles.sectionPriority}>
                      {new Date(version.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <div className={styles.sectionContent}>
                    <strong>{version.title}</strong><br />
                    {(versionPreview?.id === version.id
                      ? version.content
                      : version.content.slice(0, 180)) +
                      (versionPreview?.id === version.id ||
                      version.content.length <= 180
                        ? ""
                        : "...")}
                  </div>
                  <div className={styles.sectionBadges}>
                    <button
                      className={styles.modeBtn}
                      onClick={() =>
                        setVersionPreview((current) =>
                          current?.id === version.id ? null : version
                        )
                      }
                    >
                      {versionPreview?.id === version.id ? "收起" : "预览"}
                    </button>
                    {!legacyTest && <button className={styles.modeBtn} disabled={committing || generating}
                      onClick={() => {
                        if (!projectId || !chapterId || !confirm("将此版另存为新的草稿章？当前正文和编辑副本保持原样。")) return;
                        void commit(async () => {
                          await studio("copyVersion", projectId, chapterId, version.id);
                          setStatus("旧版副本已保存，可从章节列表打开。");
                          setTimeout(() => setStatus(""), 3000);
                        });
                      }}>恢复旧版副本</button>}
                    <button
                      className={styles.modeBtn}
                      disabled={committing || dirty || planEdited}
                      onClick={() => { if(confirm("将此版写回本章并复核后文？当前稿将保留在版本历史。只想取回文字可用恢复旧版副本。"))void handleRollback(version); }}
                    >
                      回退到此版本
                    </button>
                    {version.reason==="pre_adoption" && version.chapterRevision===chapterRevision-1 &&
                      <button className={styles.modeBtn} disabled={committing||dirty||planEdited||!!candidate}
                        onClick={()=>{if(confirm("撤销上次采纳？将恢复采纳前的正文并创建一个新修订，保留当前版本。")) void handleRollback(version);}}>
                        撤销上次采纳
                      </button>}
                    <button className={styles.removeButton} disabled={committing || generating} onClick={() => {
                      if (!projectId || !confirm(`删除 ${new Date(version.createdAt).toLocaleString()} 的「${version.title}」历史版本？该恢复点会永久移除，当前正式正文保留。`)) return;
                      void commit(async () => {
                        await deleteChapterVersion(projectId, chapterId, version.id);
                        if (versionPreview?.id === version.id) setVersionPreview(null);
                        await refreshVersions(chapterId);
                      });
                    }}>删除版本</button>
                  </div>
                </div>
              ))
            )}
          </div>
        </details>
      )}
        </div>
      </div>
      {refineEntry && refineAvailable && <Suspense fallback={null}>
        <RefinementPanel areaRef={showingCandidate?candidateArea:originalArea} key={refineEntry.key} open={refineOpen} entry={refineEntry.request} selection={range}
          base={{projectId,targetId:plannedChapterId,candidateId:showingCandidate?candidate?.id:undefined,
            hash:hashText(shownText),revision:showingCandidate?edits.savedRevision:chapterRevision}}
          blocked={generating || committing || savingPlan ? "请等本次操作完成。" : planEdited ? "请先保存章计划。" :
            showingCandidate ? !candidate || edits.state==="pending" || edits.state==="error" ? "请先保存候选修改。" : "" :
            !chapterId || bodyUnsaved ? "请先保存正式正文。" : candidate ? "已有待处理候选，请切换到候选稿。" : ""}
          composing={composing} onClose={closeRefining} onReview={toggleReview} onLocate={locate}
          onBusy={setCommitting} onApplied={result=>{
            beforeReview.current=null;
            setCandidate(result?{...result,content:result.edit?.content??result.content}:null);
            edits.reset(result?.edit?.revision);
            setShowOriginal(false);
            setTab("正文");
            setRange(undefined);
          }}/>
      </Suspense>}
      {refineOpen && !refineAvailable && <div role="alert" className={styles.reviewNotice}>
        请更新本机服务后使用局部精修。<button onClick={closeRefining}>关闭</button>
      </div>}
      {modern && !legacyTest && <ChapterReviewPanel areaRef={showingCandidate?candidateArea:originalArea} text={shownText} key={showingCandidate?candidate?.id:"original"}
        refine={refineAvailable?(runId,ids)=>startRefining({review:{runId,ids}}):undefined}
        open={reviewOpen} projectId={projectId} targetId={plannedChapterId}
        candidateId={showingCandidate?candidate?.id:undefined} planRevision={chapterPlan?.revision}
        chapterRevision={chapterRevision} hash={hashText(shownText)} onClose={dismissReview} locate={locate}
        blocked={generating || committing || savingPlan ? "请等本次操作完成。" : !planReady ? "请先确认章计划和标题。" :
          showingCandidate ? edits.state==="error" || edits.state==="pending" ? "请先保存候选修改。" : "" :
          !chapterId || bodyUnsaved ? "请先保存正式正文。" : ""}/>}
      {reviewOpen && (!modern || legacyTest) && <div role="alert" className={styles.reviewNotice}>
        请更新本机服务后使用审稿。<button onClick={dismissReview}>关闭</button>
      </div>}
      </div>
      <div className={styles.bottomBar} inert={committing || savingPlan}>
          <div className={styles.editorFooter}>
            {!showingCandidate && <strong className={styles.canonicalLabel}>
              {dirty ? "正文或标题待保存" : chapterId ? `正式正文已保存 · v${chapterRevision}` : "正式正文"}
            </strong>}
            <span className={styles.wordCount}>{showingCandidate?"候选":"正文"} · {words} / {budget.words} 字</span>
            <progress aria-label="写作进度" value={Math.min(words,budget.words)} max={budget.words}/>

            {!showingCandidate && (drafts.state === "pending" ? "编辑副本待保存" : drafts.state !== "error" && draftSavedAt && (
              <span className={styles.draftHint}>
                编辑副本已保存 {new Date(draftSavedAt).toLocaleTimeString()}
              </span>
            ))}
          </div>
        {showingCandidate && (
              <div className={styles.candidateHeader}>
                <div>
                  <strong>{candidate?.revisions?.length ? "精修候选稿" : candidate ? "AI 候选稿" : "AI 正在生成候选稿"}</strong>
                  <span>{edits.state === "pending" ? "候选修改待保存" : edits.state === "error" ? "候选修改保存失败" :
                    edits.state === "saved" || candidate?.edit ? "候选修改已保存" : "正式正文尚未改变"}</span>
                  {candidate?.conflicts?.map((edit, i) => <button key={i} onClick={() => downloadCopy(edit.content, "候选冲突稿")}>另存冲突稿 {i + 1}</button>)}
                </div>
                {candidate && (
                  <div className={styles.candidateActions}>
                    <button className={styles.secondaryBtn} onClick={() => downloadCopy(candidate.content, "候选稿")}>另存</button>
                    <button className={styles.secondaryBtn} onClick={handleRejectCandidate}>
                      废弃
                    </button>
                    <button
                      className={styles.primaryBtn}
                      onClick={handleAdoptCandidate}
                      disabled={
                        !!status ||
                        !!edits.error || (!planReady && !candidate.fromManuscript) || planEdited || bodyUnsaved
                      }
                    >
                      采纳为正文
                    </button>
                  </div>
                )}
              </div>
        )}
        {error && <span className={styles.errorText}>{error}</span>}
        {status && <span className={styles.statusText}>{status}</span>}

        {generating ? (
          <button className={styles.cancelBtn} onClick={handleCancel}>
            取消生成
          </button>
        ) : !showingCandidate && (
            <button
              className={styles.primaryBtn}
              onClick={handleGenerate}
              title={bodyUnsaved ? "请先保存正文或标题的改动" : previewError || undefined}
              disabled={
                !modern || !config ||
                bodyUnsaved || !contextPack || !verified?.messages || !!previewError || !!candidate || (rawContextEdited && !manualConfirmed) ||
                !!status ||
                !!contextPack?.blockingWarnings.length ||
                exceedsFinalBudget ||
                !planReady
              }
            >
              生成章节
            </button>
        )}
        <button
          className={styles.primaryBtn}
          hidden={showingCandidate}
          onClick={handleSave}
          disabled={!chapterContent.trim() || !!status || (!!candidate && !chapterId)}
        >
          {chapterId ? "保存修改" : "保存"}
        </button>
        {!showingCandidate && <ChapterActions>
        {!generating && (
            <button
              className={styles.secondaryBtn}
              onClick={handleSummarize}
              disabled={!config || !chapterContent.trim() || !!status}
            >
              总结记忆
            </button>
        )}
        {!showingCandidate && chapterId && (dirty || !planReady) && <span className={styles.finalHint}>{dirty ? "请先保存正文与标题再定稿" : "请先确认计划再定稿"}</span>}
        {!showingCandidate && chapterId && (
          <button
            className={styles.secondaryBtn}
            onClick={handleMarkFinal}
            disabled={
              !chapterContent.trim() ||
              !!status ||
              reviewStatus === "needs_review" ||
              dirty || !planReady || !!drafts.error
            }
            title={
              reviewStatus === "needs_review"
                ? "请先处理上游变化带来的复核提示"
                : "定稿后可用于结卷检查"
            }
          >
            标记定稿
          </button>
        )}
            {!showingCandidate && draftSavedAt && <button type="button" className={styles.removeButton}
              disabled={committing || savingPlan || generating || !!status || drafts.state === "pending" || !!drafts.error || !!edits.error}
              onClick={discardChanges}>丢弃编辑副本</button>}
        </ChapterActions>}
      </div>

    </div>
  );
}

function ModeGuideDialog({ onClose }: { onClose: () => void }) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    closeButtonRef.current?.focus();
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div
      className={styles.modeDialogBackdrop}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className={styles.modeDialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="mode-guide-title"
      >
        <div className={styles.modeDialogHead}>
          <div>
            <span>RETRIEVAL MODE</span>
            <h2 id="mode-guide-title">选择资料检索深度</h2>
          </div>
          <button ref={closeButtonRef} type="button" onClick={onClose} aria-label="关闭模式说明">×</button>
        </div>
        <p className={styles.modeDialogLead}>
          两种模式共用正文引用许可、资料预算和来源校验。先在资料库确认哪些设定可以使用。本机语义检索可独立开关。
        </p>
        <div className={styles.modeCompareGrid}>
          <section className={styles.modeCompareCard}>
            <span>FAST</span>
            <h3>快速模式</h3>
            <p>不调用 AI 规划，直接由本地规则判断相关资料。</p>
            <ul>
              <li>按卷章、视角和时间筛选，匹配检索别名与原文。</li>
              <li>固定约束直接带入，相关设定参与排序。</li>
              <li>适合开篇或目标明确的日常续写。</li>
            </ul>
          </section>
          <section className={`${styles.modeCompareCard} ${styles.modeCompareAccent}`}>
            <span>PRECISION</span>
            <h3>精细模式</h3>
            <p>先让 AI 把本章需求拆成检索计划，再由本地规则实际筛选。</p>
            <ul>
              <li>AI 可指定需要的资料类型、关键词、必读资料和应避免资料。</li>
              <li>必读资料缺失或超出预算时会阻止生成。</li>
              <li>适合人物关系复杂、伏笔回收或跨卷衔接的章节。</li>
            </ul>
          </section>
        </div>
        <div className={styles.modeDialogNote}>
          <strong>选择建议：</strong>先用快速模式覆盖日常章节；当你担心遗漏关键人物、伏笔或设定时，再切换精细模式。精细模式需要已配置 AI；未配置时会退回本地检索。
        </div>
      </section>
    </div>
  );
}
