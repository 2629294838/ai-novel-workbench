export type DocumentType =
  | "outline"
  | "volume_outline"
  | "volume_summary"
  | "arc"
  | "character"
  | "faction"
  | "location"
  | "power_system"
  | "style_guide"
  | "foreshadowing"
  | "unresolved_thread"
  | "chapter"
  | "chapter_memory"
  | "character_state"
  | "knowledge_state"
  | "note";

export const DOCUMENT_TYPE_LABELS: Record<DocumentType, string> = {
  outline: "全书大纲",
  volume_outline: "卷大纲",
  volume_summary: "卷总结",
  arc: "卷目标",
  character: "角色",
  faction: "势力",
  location: "地点",
  power_system: "力量体系",
  style_guide: "文风指南",
  foreshadowing: "伏笔",
  unresolved_thread: "未解决线索",
  chapter: "章节正文",
  chapter_memory: "章节记忆",
  character_state: "人物状态",
  knowledge_state: "已知信息",
  note: "笔记",
};

export type DocumentTypeGuide = {
  /** 作者应在这类资料里维护什么。 */
  purpose: string;
  /** 当前上下文构建器对它的真实处理方式。 */
  contextRule: string;
  /** 帮助作者开始填写的一句写法建议。 */
  writingHint: string;
  placeholder: string;
};

/**
 * 资料库是小说生成的依据台账；本表集中维护每种资料对作者的说明，
 * 避免页面只给英文/枚举值而不说明它会怎样进入 ContextPack。
 */
export const DOCUMENT_TYPE_GUIDES: Record<DocumentType, DocumentTypeGuide> = {
  outline: {
    purpose: "整部小说的主线、阶段转折与结局方向。",
    contextRule: "确认正文引用后可作为全书固定约束，建议单独摘出开篇主线。",
    writingHint: "写清主角起点、关键转折、终局与不可偏离的主线。",
    placeholder: "主线阶段、关键转折、终局方向……",
  },
  volume_outline: {
    purpose: "当前卷的章节推进、高潮、节奏与收束。",
    contextRule: "确认后用于本卷。建议将后续事件设为指定章。",
    writingHint: "按阶段写本卷开局、升级、高潮、收束和遗留问题。",
    placeholder: "本卷阶段推进、高潮、收束与遗留问题……",
  },
  volume_summary: {
    purpose: "一卷结束后的事实压缩与下一卷交接。",
    contextRule: "后续卷只能引用经记忆查证核准且仍有效的部分。",
    writingHint: "记录已发生事实、人物终态、未解线索和下一卷起点。",
    placeholder: "本卷已发生事实、人物终态、未解线索、交接事项……",
  },
  arc: {
    purpose: "当前卷要完成的目标、边界和核心冲突。",
    contextRule: "可确认本卷的一份固定目标。不同目标发生冲突时需核对。",
    writingHint: "写清本卷必须达成什么、不能越过什么、冲突如何升级。",
    placeholder: "本卷目标、边界、核心冲突与验收条件……",
  },
  character: {
    purpose: "角色性格、欲望、关系、能力、秘密和当前处境。",
    contextRule: "确认后匹配姓名与别名。秘密身份请分段设置。",
    writingHint: "区分稳定人设与会变化的状态，并写清角色不知道什么。",
    placeholder: "身份、欲望、性格底线、关系、秘密、能力与当前状态……",
  },
  faction: {
    purpose: "组织、家族、门派或阵营的目标、资源和关系。",
    contextRule: "确认后按场景匹配，基础规则可固定。",
    writingHint: "写清立场、首领、资源、内部矛盾和与主角的利益关系。",
    placeholder: "势力目标、成员、资源、内部矛盾、外部关系……",
  },
  location: {
    purpose: "地点的氛围、规则、地理关系和可触发事件。",
    contextRule: "确认后按地名、别名和场景匹配。",
    writingHint: "写能影响剧情的规则与细节，而不只写景观介绍。",
    placeholder: "地点氛围、空间规则、关键场景、人物活动与风险……",
  },
  power_system: {
    purpose: "能力、境界、代价、限制与战斗判定规则。",
    contextRule: "确认后按场景检索。不可突破的限制建议设为固定必读。",
    writingHint: "先写规则与代价，再写等级；避免只列名词。",
    placeholder: "能力来源、境界、限制、代价、克制关系与升级条件……",
  },
  style_guide: {
    purpose: "叙事人称、语言节奏、禁用表达和整体文风。",
    contextRule: "确认后可作为全书固定约束。",
    writingHint: "用正反例说明应该怎样写、不要怎样写。",
    placeholder: "叙事视角、句式节奏、对话风格、禁用表达、参考片段……",
  },
  foreshadowing: {
    purpose: "已经埋下、计划回收或需要避免提前揭示的伏笔。",
    contextRule: "仅授权埋设线索所需的内容。回收时间和谜底单独管理。",
    writingHint: "写清埋设位置、当前表象、真实含义、回收条件和禁揭示内容。",
    placeholder: "埋设位置、读者所见、真实含义、回收计划、禁揭示事项……",
  },
  unresolved_thread: {
    purpose: "尚未解决的冲突、疑问、承诺或需要回收的线索。",
    contextRule: "已发生的线索在记忆查证中核准生效和回收时间。",
    writingHint: "每条写清由谁提出、何时出现、当前状态和预期回收方式。",
    placeholder: "线索来源、当前状态、关联人物、回收条件与截止卷章……",
  },
  chapter: {
    purpose: "导入或参考用的章节原文资料。",
    contextRule: "正文证据需要记忆查证核准。日常正文在章节工作台维护。",
    writingHint: "仅在导入旧稿或需要引用外部章节时使用，避免与正式章节重复。",
    placeholder: "导入章节或仅供参考的原文……",
  },
  chapter_memory: {
    purpose: "章节完成后的短记忆：事实、人物状态、未解问题和交接钩子。",
    contextRule: "交接须与上章一致。只有已核准的内容可进入下一章。",
    writingHint: "通常由章后任务生成；手工修改时必须与正式正文保持一致。",
    placeholder: "本章发生了什么、人物状态如何变化、下一章必须承接什么……",
  },
  character_state: {
    purpose: "角色在某一时点的临时位置、伤势、关系或目标变化。",
    contextRule: "动态状态从已生效的确认事实中取得。",
    writingHint: "写时间点与变化原因，避免覆盖角色档案中的长期设定。",
    placeholder: "生效时间、角色当前状态、变化原因、他人知情范围……",
  },
  knowledge_state: {
    purpose: "人物或读者已知、未知、误解的信息边界。",
    contextRule: "在记忆查证中设置读者和视角人物的得知时间。",
    writingHint: "分别列出谁知道、谁误以为、谁绝不能提前得知。",
    placeholder: "信息内容、知情者、误解者、保密条件与揭示时机……",
  },
  note: {
    purpose: "暂存灵感、研究材料或尚未归类的创作笔记。",
    contextRule: "笔记默认留给作者。可将世界观等内容单独授权用于正文。",
    writingHint: "给笔记加人物、地点、事件等标签，方便后续章节检索。",
    placeholder: "零散灵感、待验证设定、资料摘录或后续需要归类的想法……",
  },
};

export const DOCUMENT_PRIORITY_LABELS: Record<NovelDocument["priority"], string> = {
  critical: "关键",
  high: "高",
  medium: "中",
  low: "低",
};

export const DOCUMENT_STATUS_LABELS: Record<NovelDocument["status"], string> = {
  draft: "草稿",
  confirmed: "已确认",
  archived: "已归档",
};

export const DOCUMENT_PRIORITY_GUIDES: Record<NovelDocument["priority"], string> = {
  low: "低：只提供轻微召回权重，适合背景补充。",
  medium: "中：一般资料的默认选择，会参与相关性排序。",
  high: "高：重要设定，相关章节更倾向优先带入。",
  critical: "关键：最高召回权重；仍应只给不可遗漏的核心约束。",
};

export const DOCUMENT_STATUS_GUIDES: Record<NovelDocument["status"], string> = {
  draft: "草稿：可供作者查阅，正文引用需单独审核。",
  confirmed: "已确认的资料可供作者和策划参考。正文使用前需要确认设定引用或记忆证据。",
  archived: "已归档：不会进入新的上下文包，保留作历史查阅。",
};

export type NovelDocument = {
  id: string;
  version: number;
  revision: number;
  contentHash: string;
  projectId: string;
  volumeId?: string;
  title: string;
  type: DocumentType;
  tags: string[];
  priority: "low" | "medium" | "high" | "critical";
  status: "draft" | "confirmed" | "archived";
  content: string;
  summary?: string;
  memoryRefs?: {id:string;revision:number}[];
  sourceRefs?: Array<{
    sourceType: "chapter" | "document" | "volume" | "chapter_plan" | "story_fact";
    sourceId: string;
    revision: number;
    contentHash: string;
  }>;
  stale?: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ContextSection = {
  id: string;
  title: string;
  sourceDocumentIds: string[];
  priority: "low" | "medium" | "high" | "critical";
  content: string;
  matchReasons?: string[];
};
