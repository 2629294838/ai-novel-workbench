import {
  legacyTest, getSettings, saveSettingDocument, listDocumentsByProject, createDocument, updateDocument, deleteDocument, getActiveVolume, listVolumes,
} from "../features/storage/client";
import { useState, useEffect, useCallback, useRef } from "react";
import { SettingPanel } from "./SettingPanel";
import {defaultPurpose,supportsSetting,type Selection} from "../features/memory/settings";
import { useBlocker, useParams, useSearchParams } from "react-router";
import { DOCUMENT_PRIORITY_LABELS, DOCUMENT_PRIORITY_GUIDES, DOCUMENT_STATUS_LABELS, DOCUMENT_STATUS_GUIDES, DOCUMENT_TYPE_LABELS, DOCUMENT_TYPE_GUIDES, type NovelDocument, type DocumentType } from "../features/documents/documentTypes";
import type { Volume } from "../features/workbench/workbenchTypes";
import styles from "./DocumentLibraryPage.module.css";

const discardEdits = () => window.confirm("这份资料有未保存的修改。确定放弃修改并离开吗？");

const DOC_TYPES: { value: DocumentType; label: string }[] = Object.entries(
  DOCUMENT_TYPE_LABELS
).map(([value, label]) => ({ value: value as DocumentType, label }));

export default function DocumentLibraryPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [params]=useSearchParams();
  const [rules,setRules]=useState<string[]>([]);
  const [error, setError] = useState("");
  const [documents, setDocuments] = useState<NovelDocument[]>([]);
  const editingRef=useRef(false);
  const [selected, setSelected] = useState<NovelDocument | null>(null);
  const [typeFilter, setTypeFilter] = useState<DocumentType | "">("");
  const [search, setSearch] = useState("");
  const [volumeFilter, setVolumeFilter] = useState<string>("");
  const [priorityFilter, setPriorityFilter] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [volumes, setVolumes] = useState<Volume[]>([]);
  const [activeVolumeId, setActiveVolumeId] = useState<string | undefined>();

  const load = useCallback(async () => {
    if (!projectId) return;
    const docs = await listDocumentsByProject(projectId);
    setDocuments(docs);
    setSelected(current=>{
      const latest=docs.find(d=>d.id===current?.id);
      if(editingRef.current||!current||!latest||latest.revision===current.revision)return current;
      return latest.content===current.content&&current.status==="draft"&&latest.status==="confirmed"?latest:current;
    });
    if(!legacyTest)setRules((await getSettings(projectId)).rules.map(r=>r.sourceId));
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    listDocumentsByProject(projectId).then(docs=>{setDocuments(docs);const id=params.get("document");if(id)setSelected(docs.find(d=>d.id===id)??null);}).catch(e => setError(e.message));
    if(!legacyTest)getSettings(projectId).then(d=>setRules(d.rules.map(r=>r.sourceId))).catch(e=>setError(e.message));
    listVolumes(projectId).then(setVolumes).catch(e => setError(e.message));
  }, [projectId,params]);

  useEffect(() => {
    if (!projectId) return;
    getActiveVolume(projectId).then((v) => setActiveVolumeId(v?.id)).catch(e => setError(e.message));
  }, [projectId]);

  const filtered = documents.filter((doc) => {
    if (typeFilter && doc.type !== typeFilter) return false;
    if (volumeFilter === "__none__" && doc.volumeId) return false;
    if (volumeFilter && volumeFilter !== "__none__" && doc.volumeId !== volumeFilter) return false;
    if (priorityFilter && doc.priority !== priorityFilter) return false;
    if (statusFilter && doc.status !== statusFilter) return false;
    if (search) {
      const q = search.toLowerCase();
      if (
        !doc.title.toLowerCase().includes(q) &&
        !doc.content.toLowerCase().includes(q) &&
        !doc.tags.some((t) => t.toLowerCase().includes(q))
      ) return false;
    }
    return true;
  }).sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

  const handleCreate = async () => {
    if (!projectId || (editingRef.current && !discardEdits())) return;
    const doc = await createDocument(projectId, {
      title: "新文档",
      type: "note",
      volumeId: activeVolumeId,
    });
    await load();
    setSelected(doc);
  };

  const handleSave = async (doc: NovelDocument,purpose?:Selection["purpose"]) => {
    const saved = purpose?await saveSettingDocument(doc.projectId,doc,purpose):await updateDocument(doc.id, {
      volumeId:doc.volumeId??"",
      title: doc.title,
      content: doc.content,
      type: doc.type,
      priority: doc.priority,
      status: doc.status,
      tags: doc.tags,
    }, doc.revision);
    setSelected(current => current?.id === saved.id ? saved : current);
    await load();
  };

  const handleDelete = async (id: string) => {
    if (!selected || selected.id !== id || !confirm(`确定删除资料「${selected.title}」？本资料的正文引用会一并移除，关联资料会标为过期，章节正文保留。`)) return;
    await deleteDocument(id, projectId, selected.revision);
    if (selected?.id === id) setSelected(null);
    await load();
  };

  return (
    <div className={styles.page}>
      {error && <p role="alert">{error}</p>}
      <div className={styles.header}>
        <div>
          <div className={styles.eyebrow}>STORY REFERENCE</div>
          <h1>资料库</h1>
          <p className={styles.headerLead}>
            选择可用于正文的设定、人物和卷纲。已发生的情节在记忆查证中核准。
          </p>
        </div>
        <div className={styles.headerActions}>
          {projectId&&<SettingPanel project={projectId} onChange={()=>void load().catch(e=>setError(e.message))}/>}
          <button className={styles.createBtn} onClick={() => handleCreate().catch(e => setError(e.message))}>
            + 新建文档
          </button>
        </div>
      </div>

      <div className={styles.content}>
        {/* Left: Filters */}
        <aside className={styles.filters} aria-label="资料筛选">
          <div className={styles.filterHeading}>
            <span>筛选资料</span>
            <small>只影响列表，不会修改资料</small>
          </div>
          <input
            className={styles.searchInput}
            placeholder="搜索文档..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className={styles.filterSection}>
            <div className={styles.filterTitle}>文档类型</div>
            <select
              className={styles.select}
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value as DocumentType | "")}
            >
              <option value="">全部</option>
              {DOC_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.filterSection}>
            <div className={styles.filterTitle}>所属卷</div>
            <select
              className={styles.select}
              value={volumeFilter}
              onChange={(e) => setVolumeFilter(e.target.value)}
            >
              <option value="">全部</option>
              <option value="__none__">未分配</option>
              {volumes.map((v) => (
                <option key={v.id} value={v.id}>{v.title}</option>
              ))}
            </select>
          </div>
          <div className={styles.filterSection}>
            <div className={styles.filterTitle}>优先级</div>
            <select
              className={styles.select}
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
            >
              <option value="">全部</option>
              <option value="critical">关键</option>
              <option value="high">高</option>
              <option value="medium">中</option>
              <option value="low">低</option>
            </select>
          </div>
          <div className={styles.filterSection}>
            <div className={styles.filterTitle}>状态</div>
            <select
              className={styles.select}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="">全部</option>
              <option value="draft">草稿</option>
              <option value="confirmed">已确认</option>
              <option value="archived">已归档</option>
            </select>
          </div>
          <div className={styles.filterNote}>
            <strong>优先级不是强制注入。</strong>
            保存后可单独授权原文、选中段或安全短版。未授权的资料仅供作者查阅和卷策划。
          </div>
        </aside>

        {/* Center: Document List */}
        <section className={styles.docList} aria-label="资料清单">
          <div className={styles.listHeader}>
            <span>资料清单</span>
            <small>{filtered.length} / {documents.length} 份</small>
          </div>
          {filtered.map((doc) => (
            <div
              key={doc.id}
              className={`${styles.docItem} ${
                selected?.id === doc.id ? styles.selected : ""
              }`}
              onClick={() => {
                if (editingRef.current && (selected?.id === doc.id || !discardEdits())) return;
                setSelected(doc);
              }}
            >
              <div className={styles.docTitle}>{doc.title}</div>
              <div className={styles.docMeta}>
                <span className={styles.typeBadge}>{DOCUMENT_TYPE_LABELS[doc.type]}</span>
                <span className={styles.priority}>{DOCUMENT_PRIORITY_LABELS[doc.priority]}</span>
                <span>{DOCUMENT_STATUS_LABELS[doc.status]}</span>
              </div>
            </div>
          ))}
          {filtered.length === 0 && (
            <div className={styles.empty}>没有匹配的文档</div>
          )}
        </section>

        {/* Right: Editor */}
        <div className={styles.editor}>
          {selected ? (
            <DocumentEditor
              key={selected.id + ":" + selected.revision}
              editingRef={editingRef} document={selected} volumes={volumes} authorized={rules.includes(selected.id)} refresh={()=>void load().catch(e=>setError(e.message))}
              onSave={handleSave}
              onDelete={id => handleDelete(id).catch(e => setError(e.message))}
            />
          ) : (
            <div className={styles.empty}>选择一个文档进行编辑</div>
          )}
        </div>
      </div>
    </div>
  );
}

function DocumentEditor({
  document: doc,volumes,authorized,refresh,editingRef,
  onSave,
  onDelete,
}: {
  editingRef:{current:boolean};document: NovelDocument;volumes:Volume[];authorized:boolean;refresh:()=>void;
  onSave: (doc: NovelDocument,purpose?:Selection["purpose"]) => Promise<void>;
  onDelete: (id: string) => void;
}) {
  const [volume,setVolume]=useState(doc.volumeId??"");
  const [purpose,setPurpose]=useState<Selection["purpose"]>(defaultPurpose(doc.type));
  const [title, setTitle] = useState(doc.title);
  const [content, setContent] = useState(doc.content);
  const [type, setType] = useState<DocumentType>(doc.type);
  const [priority, setPriority] = useState(doc.priority);
  const [status, setStatus] = useState(doc.status);
  const [tags, setTags] = useState(doc.tags.join(", "));
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  useEffect(()=>{editingRef.current=dirty;return ()=>{editingRef.current=false;};},[editingRef,dirty]);
  const blocker = useBlocker(dirty);
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    if (!dirty || discardEdits()) blocker.proceed();
    else blocker.reset();
  }, [blocker, dirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const markDirty = () => setDirty(true);

  const handleSave = async (authorize=false) => {
    if(authorize&&!confirm("按“"+(purpose==="fixed"?"固定必读":"相关时引用")+"”确认整篇资料并用于"+(volume?"本卷":"全书")+"正文？如有隐藏内容，请取消并使用分段设置。"))return;
    setSaving(true);
    try {
      await onSave({
        ...doc,volumeId:volume||undefined,
        title,
        content,
        type,
        priority,
        status,
        tags: tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
      },authorize?purpose:undefined);
      setDirty(false);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "保存失败");
    } finally { setSaving(false); }
  };

  const charCount = content.length;
  const typeGuide = DOCUMENT_TYPE_GUIDES[type];

  return (
    <div className={styles.editorInner} inert={saving}>
      {saveError && <p role="alert">{saveError}</p>}
      <div className={styles.titleRow}>
        <input
          className={styles.titleInput}
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            markDirty();
          }}
          placeholder="文档标题"
        />
        <button
          className={styles.editorGuideButton}
          type="button"
          onClick={() => setGuideOpen(true)}
          aria-haspopup="dialog"
          aria-label="打开资料说明"
          title="资料说明"
        >
          ?
        </button>
      </div>
      <div className={styles.editorMeta}>
        <label>
          <span>资料类型</span>
          <select
            value={type}
            onChange={(e) => {
              setType(e.target.value as DocumentType);setPurpose(defaultPurpose(e.target.value));
              markDirty();
            }}
          >
            {DOC_TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>召回优先级</span>
          <select
            value={priority}
            onChange={(e) => {
              setPriority(e.target.value as NovelDocument["priority"]);
              markDirty();
            }}
          >
            <option value="low">低</option>
            <option value="medium">中</option>
            <option value="high">高</option>
            <option value="critical">关键</option>
          </select>
        </label>
        <label>
          <span>资料状态</span>
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as NovelDocument["status"]);
              markDirty();
            }}
          >
            <option value="draft">草稿</option>
            <option value="confirmed">已确认</option>
            <option value="archived">已归档</option>
          </select>
        </label>
      </div>
      {!legacyTest&&supportsSetting(type)&&<div className={styles.editorMeta}>
       <label><span>适用资料卷</span><select value={volume} disabled={volumes.some(v=>v.outlineDocumentId===doc.id||v.summaryDocumentId===doc.id)} onChange={e=>{setVolume(e.target.value);markDirty();}}>
       <option value="">全书</option>{volumes.map(v=><option key={v.id} value={v.id}>{v.title}</option>)}</select></label>
       {!authorized&&<label><span>整篇用途</span><select value={purpose} onChange={e=>setPurpose(e.target.value as Selection["purpose"])}><option value="fixed">固定必读</option><option value="related">相关时引用</option></select></label>}
       {!dirty&&content.trim()&&status!=="archived"&&!doc.stale&&<SettingPanel project={doc.projectId} documentId={doc.id} label={authorized?"核对引用":"分段设置"} onChange={refresh}/>}
       </div>}
      <label className={styles.tagsField}>
        <span>检索标签 <small>用逗号分隔；角色名、地点名和事件名最有效</small></span>
        <input
          className={styles.tagsInput}
          value={tags}
          onChange={(e) => {
            setTags(e.target.value);
            markDirty();
          }}
          placeholder="如：沈砚，东海城，灵脉"
        />
      </label>
      <textarea
        className={styles.contentArea}
        value={content}
        onChange={(e) => {
          setContent(e.target.value);
          markDirty();
        }}
        placeholder={typeGuide.placeholder}
      />
      <div className={styles.editorFooter}>
        <span className={styles.charCount}>{charCount} 字</span>
        <div className={styles.editorActions}>
          {!legacyTest&&!authorized&&supportsSetting(type)&&status!=="archived"&&!doc.stale&&<button className={styles.guideToggle} disabled={!content.trim()} onClick={()=>handleSave(true)}>确认并用于正文</button>}
          {dirty && <button className={styles.cancelBtn} onClick={() => {
            setTitle(doc.title);setVolume(doc.volumeId??"");setPurpose(defaultPurpose(doc.type));
            setContent(doc.content);
            setType(doc.type);
            setPriority(doc.priority);
            setStatus(doc.status);
            setTags(doc.tags.join(", "));
            setDirty(false);
            setSaveError("");
          }}>取消</button>}
          {dirty && (
            <button className={styles.saveBtn} onClick={()=>handleSave()}>
              保存
            </button>
          )}
          <button
            className={styles.deleteBtn}
            onClick={() => onDelete(doc.id)}
          >
            删除
          </button>
        </div>
      </div>
      {guideOpen && (
        <DocumentGuideDialog
          type={type}
          priority={priority}
          status={status}
          onClose={() => setGuideOpen(false)}
        />
      )}
    </div>
  );
}

function DocumentGuideDialog({
  type,
  priority,
  status,
  onClose,
}: {
  type: DocumentType;
  priority: NovelDocument["priority"];
  status: NovelDocument["status"];
  onClose: () => void;
}) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const typeGuide = DOCUMENT_TYPE_GUIDES[type];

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
      className={styles.guideDialogBackdrop}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className={styles.guideDialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="document-guide-title"
      >
        <div className={styles.dialogHead}>
          <div>
            <span>REFERENCE NOTE</span>
            <h2 id="document-guide-title">资料如何参与生成</h2>
          </div>
          <button ref={closeButtonRef} type="button" onClick={onClose} aria-label="关闭资料说明">×</button>
        </div>

        <div className={styles.dialogIntro}>
          卷策划可以参考资料原文。章节续写只使用已授权的设定和已核准的记忆。原文改动后需重新核对。
        </div>

        <section className={styles.dialogCurrent} aria-label="当前资料说明">
          <div className={styles.dialogCurrentHead}>
            <span>当前正在编辑</span>
            <strong>{DOCUMENT_TYPE_LABELS[type]}</strong>
          </div>
          <p>{typeGuide.purpose}</p>
          <div className={styles.dialogFacts}>
            <div><small>进入生成</small><span>{typeGuide.contextRule}</span></div>
            <div><small>建议写法</small><span>{typeGuide.writingHint}</span></div>
            <div><small>当前优先级</small><span>{DOCUMENT_PRIORITY_GUIDES[priority]}</span></div>
            <div><small>当前状态</small><span>{DOCUMENT_STATUS_GUIDES[status]}</span></div>
          </div>
        </section>

        <details className={styles.dialogAtlas} open>
          <summary>全部 {DOC_TYPES.length} 种资料类型</summary>
          <div className={styles.dialogAtlasGrid}>
            {DOC_TYPES.map((item) => (
              <div
                className={`${styles.dialogAtlasItem} ${item.value === type ? styles.dialogAtlasCurrent : ""}`}
                key={item.value}
              >
                <strong>{item.label}</strong>
                <span>{DOCUMENT_TYPE_GUIDES[item.value].purpose}</span>
              </div>
            ))}
          </div>
        </details>
      </section>
    </div>
  );
}
