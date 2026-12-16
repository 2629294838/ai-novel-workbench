# 31 - Pagekin 创作提示词参考

2026-12-16 · 对照灿梦本机服务 6.5.0 与书童 Pagekin 1.5.6（[ed9bb3562](https://github.com/EthanYoQ/Pagekin/tree/ed9bb3562b63b4d658479a87a28e15f204cff314)）

## 先看一个写作问题

第七章末，陆遥把信压回账本，只答应明早交给阿梨。第八章计划要求「原信交到阿梨手中，寄信人身份保持未知」。模型却写了两人又谈了一遍明早交信。原文很流畅，信仍然没交出去。

这个问题涉及的要素在灿梦现有结构里都有对应位置：上一章交接提供起点，章计划写明本次目标、必发生、结束状态与验收条件，权限筛选控制可以透露什么，候选稿保留实际输出；单章审稿按目标编号逐项核对并要求逐字引证，局部精修可只改指定选段，定向复查验证所选问题是否解决。下面以此为例，对照两套工具怎样把这些要求写进提示词和校验逻辑。

## 1. 两套工具怎样陪作者写完一本书

对照范围为本地 `projects/web/临时文档/Pagekin` 的桌面主程序与内置提示词模板。另附的 [DeepSeek Harness 插件](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/plugins/dsh-ai-novel-writer/README.md) 是独立的 0.1.0 预览版，采用自己的项目格式，不计入桌面功能比较。下表分别记录两套工具的现有入口与实现方式。

| 创作环节 | 书童 Pagekin | 灿梦现状（6.5.0） | 对照说明 |
|---|---|---|---|
| 只有一个念头 | 按设定、架构、蓝图、正文推进。原桌面聊天面板已[删除](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/docs/adr/0060-remove-unreachable-renderer-agent-panel.md) | 灵感开书自由构思、主动追问、整理创作成果、按出处核对原话、预览修改后建书；同书讨论与卷策划会话 | 灿梦以对话式开书为主，Pagekin 以分步架构向导为主 |
| 设定和人物 | 分步起草前提、角色、世界、情节，可看角色关系和待确认建议 | 资料库有角色、世界观、力量体系、势力、文风等模板与正文引用许可；助手可生成修改提案；人物与伏笔页按章末展示人物状态、关系图与待定/冲突处理 | Pagekin 按步骤生成架构；灿梦以资料库、引用许可与事实/知情记录承载设定 |
| 分卷和未来章节 | 分块生成章节蓝图，核对角色、起点、终点、视角，可续跑 | 卷章规划三至五章提案或手排，可编辑、拆分、移动、搁置、恢复、重做；确认后生成章计划（目标、冲突、视角、必发生、禁揭示、结尾钩子、验收标准、开场/结束状态、目标字数） | 两者都支持跨章规划；灿梦把提案确认成章计划并接入场景与正文生成，Pagekin 蓝图字段更偏章节功能和角色关系 |
| 章节衔接 | 写前短细纲、前章材料、未来规划边界；首章与后续章各有模板 | 正文模板按开篇/续章/回改切换 `writingInstructions`；上章交接、接续动作、钉选材料、当前卷约束、作者计划与可选场景细纲随上下文进入生成 | 两者都区分首章与续章；灿梦把衔接约束放在上下文构建与冻结消息里，Pagekin 放在分模板与短细纲里 |
| 人物在第 N 章的状态 | 时间线和关系变化可追溯到原文，手改可指定时点 | 人物与伏笔页按章末切换作者/读者/视角人物，依据生效章、结束章、读者知情、人物知情、可揭示时点、实体别名与来源版本展示状态、关系变化和证据 | 灿梦的语义更细（区分谁知道、何时得知与来源授权）；Pagekin 提供按章状态时间线与手改生效章 |
| 伏笔管理 | 可指派、顺延、撤销，写前列任务，审后区分推进和回收，作者确认 | 伏笔排期可提前、延后、撤销、归档、恢复；回收条件由作者填写，确认时必须在本书章节中逐字引用原句；到期线索进入上下文；后续修改使旧引文待复核 | 两者都有伏笔排期与回收确认；灿梦把回收绑定到逐字证据和失效传播 |
| 章节审稿 | 冻结目标，正文逐项举证，另列一般问题；修稿后能定向复验 | 单章审稿冻结章计划目标编号，逐段正文要求举证；程序校验段号、逐字唯一引文、主体和时点，无法支撑的判断降为证据不足；支持忽略、有意安排、恢复和过期只读；范围审校另做记录检查与逐章串行审稿 | 两者都有目标级举证审稿；灿梦区分单章审稿与全卷范围审校 |
| 局部改写 | 选区续写、润色、扩写、转对话、批注统一修改、差异确认 | 选区工具条提供润色、扩写、精简、插写、转对白、批注；审稿意见可转局部精修；逐项编辑、重做、拒绝、应用到候选稿、撤销本次精修、定向复查 | 两者都通过差异确认而非直接覆盖；灿梦另有批注管理、审稿转精修和定向复查 |
| 旧章返修 | 重开定稿，替换前提示影响，给后续未定稿蓝图提最小修改 | 返修影响清单汇总原文、事实原句、后章、相关人物、计划、伏笔与卷总结；写回沿用版本保存与后章待复核；例外绑定依据；版本页可撤销上次采纳 | 灿梦把返修影响与后章复核标记、证据失效联动；Pagekin 侧重影响预览和后续蓝图建议 |
| 章后和结卷 | 定稿后入库、记录章节要点、角色状态和关系变化 | 章节交接、结构化提取（带引文 JSON 提案待确认）、作者核准、卷总结与结卷门槛、跨卷交接；旧记忆随正文变化失效 | 两者都在定稿后提取结构化信息；灿梦保留提案与作者确认，Pagekin 直接更新知识库与角色卡 |
| 旧作和参考书 | TXT、Markdown、EPUB 拆章，自己的原稿与参考小说分流，可反推架构与蓝图 | TXT/MD/无加密文字 EPUB 拆章，自有原稿发布为新作品草稿，参考作品隔离存放；资料反推（1～30 章、原句定位、逐条选择、冲突另存待核对）；文风实验室 | 两者都支持长文导入和逆向整理；灿梦以批次确认、引用校验与冲突待核对落地，Pagekin 以导入后直接生成架构、蓝图和文风分析为主 |
| 资料检索 | 创作资料和先前定稿分开取材，可选重排，记录送入材料；拆书参考另行处理 | 本机中文全文、可选 Ollama 向量、混合排序、书稿可见性、来源校验、人工增删；设定召回与剧情记忆统一预算 | 灿梦强调许可、来源校验与评测；Pagekin 强调资料分组与检索快照复用 |
| 联网查证 | 未发现与灿梦同等的桌面会话搜索入口 | 自由构思、作品讨论和卷策划可按开关查询 OpenAlex / 博查 / Tavily，关键词确认、勾选至多 5 项、来源随对话保留 | 灿梦提供按次授权的会话联网搜索；Pagekin 无对应入口 |
| 提示词与模型 | 规划、写稿、审稿、修稿、定稿按阶段选模型，可按作品定制指导 | 十类任务预设 + 模型方案，会话可单独选模型；规则库按规划/正文/审稿/修稿四阶段管理，支持作品覆盖全局、变量口吻/节奏、启用停用与预览 | 两者都把模型分配和文本指导分开；Pagekin 可编辑完整提示词模板，灿梦以阶段化短规则覆盖为主 |
| 保存与编辑 | 未保存副本、历史稿对比、定稿正文回收站、运行侧页 | 编辑副本、冲突保护、章节版本、撤销上次采纳、单章回收站（恢复原章或另存副本，彻底删除需输入章名）、生成记录、快照备份 | 两者都提供恢复机制；灿梦回收站与版本/采纳事务衔接，Pagekin 有未保存副本与运行侧页 |
| 导出与分发 | 分章或合并 Markdown、TXT、本地或 WebDAV 备份，多语言桌面界面 | 浏览器工作台 + 本机服务，SQLite 书库；JSON v5 备份、每日/每周快照、合并 TXT/MD 与分章 ZIP 阅读稿 | 灿梦有快照轮转与阅读稿筛选；Pagekin 有 WebDAV、桌面分发和多语言界面 |

### 对照口径

- 灿梦当前版本为 6.5.0，SQLite schema 6，项目包 v5；界面为中文。
- Pagekin 的单章审稿、未定稿蓝图检查和定向复验不等同于整本定稿已逐章审校；写前短细纲不等同于长期场景库；蓝图批次和批量写正文各有范围上限。
- Pagekin 同样有资料分组、快照复用、变更检查和人工修稿/回收确认（见其 ADR 0063 与功能指南）；灿梦额外区分读者授权与视角人物授权、短版与原文。
- Pagekin 界面支持中文、英文、日文，项目写作语言支持中文、英文，二者分开选择。

## 2. Pagekin 值得参考的提示词设计

### 2.1 章计划到审稿的三层拆分

Pagekin 的写作提示词把同一份作者信息拆成三种用途：

| 作者输入 | 写作要求 | 审查依据 |
|---|---|---|
| 「原信交给阿梨」 | 正文呈现交接的动作和结果 | 原信是否实际换了持有人。口头允诺、回忆旧事、递出另一封信都不够 |
| 「阿梨仍不知道寄信人」 | 控制她能说和能推断的范围 | 出现越权言行才报问题。无需专门让她再声明一次自己不知情 |
| 「下一章才拆信」 | 本章停在交接完成，避免提前拆信 | 单独检查是否越过终点。后稿有计划也不能作为本章完成的凭据 |

- 冻结目标：`src/shared/chapter-goal-review.ts` 的 `freezeChapterGoals` 从本章的 `keyEvents` 与 `mustShow` 生成检查项，`withChapterAvoidGoals` 追加禁写项，`withChapterThreadGoals` 追加伏笔任务；背景和后续章要求不进入本章检查清单。
- 首章与续章：首章用人物当下想做的事引出必要规则，续章从上章已完成动作之后写起；回改前面的章节先算章序和授权材料，禁止拿最新状态回填过去。
- 计划边界：结尾钩子是读者接下来想知道的问题，结束状态是下一章可以从哪里起笔；二者可以同时存在。
- 写前细纲：短细纲回答“本章怎样推进”，精细检索回答“找哪些资料”；细纲是独立可选步骤，复用本次授权材料，每开一次会多一次模型请求，只随候选保留，不直接加入事实记忆。
- 审校绑定：从已确认计划生成稳定检查项，原始要求按修订号保存；报告绑定候选正文、手改版本和证据版本；缺号、重号、无效引文或过期版本回到待核对；不凭模型自报的完成率自动定稿。

灿梦现有对应机制：章计划（`src/features/workbench/chapterPlanStore.ts`）包含目标、冲突、视角、必发生、禁揭示、结尾钩子、验收标准、开场/结束状态、目标字数；连续规划（`src/features/studio/planning.ts`）生成三至五章提案并转为章计划；可选场景（`planning.ts` 的 `scene/outlineSchema`、`src/pages/studio/Scenes.tsx`）在确认后注入生成消息；`src/features/production/contextPreflight.ts` 根据 `writingMode` 选择开篇/续章/回改指导并追加正文阶段规则，实际消息随 `ContextSnapshot` 冻结；单章审稿（`chapterReview.ts`、`reviewEvidence.ts`）把计划冻结为 G/M/E/A/H/T 目标；局部精修与定向复查分别处理单点修改与复验。

目标核对函数的行为对照：

| 行为 | Pagekin `chapter-goal-review.ts` | 灿梦 `reviewEvidence.ts` |
|---|---|---|
| 冻结范围 | `freezeChapterGoals` 取本章 `keyEvents` 与 `mustShow`；背景与后续章要求不进入清单 | `freezeGoals` 取计划目标 G、必发生 M、结束状态 E、验收 A、钩子 H、到期伏笔 T；背景、开场与禁写项分开 |
| 缺失或重复 | `normalizeChapterGoalReview` 将缺证据或编号重复/无效的项退回 `unknown`，并标记覆盖异常 | `readReview` 遇段号或目标编号重复、缺失、越界时拒绝整份报告；单条引文不唯一、主体不在引文或时点不符时降为“证据不足” |
| 引文定位 | `locateGoalEvidence` 在当前稿中查找连续原句；带外层引号时去掉引号并要求唯一出现 | `locate` 在当前段内查找逐字连续引文；同段重复时不猜位置 |
| 承诺与交付 | 目标提示要求 completed/unmet 提供逐字证据，未提及或无法判断用 unknown | 提示词与 `unsupportedResult` 区分承诺、推迟、拒绝、回忆与真实交付，并校验交付动词、对象和接收者 |
| 覆盖语义 | `coverage` 取 complete/unknown/not_configured；证据可定位不等于语义成立 | `full` 仅在返回全部实际段号且正文未被遮蔽时为真；覆盖表示核对范围，不等于语义正确 |

### 2.2 选区、批注、修稿与复验

Pagekin 的选区生成（`electron/services/editor-inline-generation.ts`）区分两种动作：

- **替换一段**只返回替换文字。
- **插在两段之间**读取后文第一句来决定在哪里停笔，不把下一段的动作提前演一遍。这比笼统写“自然衔接”更可控。

批注与差异确认的流程是：多处批注合并为一次“统一修改”请求，结果以红删绿增的差异显示，支持逐处编辑、重新生成、接受或全部接受，并保留批注历史；修改结果不直接覆盖原稿。复验只回答所选问题是否解决，同时检查局部修复后有没有继续沿用旧状态的句子；其他段落未经选择则保持原样，完整审稿另行发起。

灿梦现有对应机制（`src/features/production/refinement.ts`、`refinementCommands.ts`、`refinementSource.ts`、`chapterAdoption.ts`）：

- 选区绑定目标章、正文或候选版本、原句、段落和字符区间；相同句子出现两次也可只改指定处。
- 选区工具条提供润色、扩写、精简、插写、转对白和批注；“局部精修 → 选区”另有替换和自定义指导。插写要求在后文第一个动作或台词前收笔，程序会拦截重复下一句原文的插写。
- 批注可暂存、停用、重新定位、删除；勾选的批注或审稿意见可转为一组精修请求。应用到候选稿时一次检查所有已选区间、原句、建议版本与来源，冲突则整批拒绝；按原位置从后向前应用，非选中文字保持原样。
- 可撤销最近一组应用，也可对最近一次修改发起定向复查，只检查所选问题的原句、新文字及衔接片段，结果区分已解决、仍存在、证据不足，新增问题单列“新发现”。
- 精修请求不携带整章取材包或审稿模型的自由推理；禁写项只转成限制，并在切片前做遮蔽。

### 2.3 伏笔、人物与返修的影响关联

以“盐渍信封”为例：第 3 章出现盐渍，第 8 章查到它来自旧渡口，第 12 章才确认寄信路线。第 8 章属于推进；若第 8 章只复述信封有盐渍，线索依然未动。线索的回收条件由作者事先说明。

Pagekin 的组织方式：

- 在章节计划旁列出“本章到期、已逾期、作者指定”的伏笔；未获授权的谜底只在作者核查页显示，给正文模型的可以是“让主角发现一处与邮路有关的新痕迹，保留寄信人身份”；允许提前、延后、取消指派、撤销和手动确认回收。
- 人物时间线优先从已核准的状态、物品、知情和原文生成，区分角色声称、传闻、作者确认及相互矛盾的记录；冲突并列展示，不额外建立会覆盖原记录的“最新人物状态”编辑器。
- 返修第 7 章把原信改成抄本时，先列出受影响的第 8 章持有关系、第 12 章回收条件和相关卷总结；对未定稿的未来计划提供原句对照，遇到梦境、回忆、伪装或正文已交代转折时允许保留；已写正文由作者决定是否处理。

灿梦现有对应机制（`src/features/studio/continuity.ts`、`schedule.ts`、`delivery.ts`、`src/pages/studio/Impact.tsx`、`src/features/production/dependencyInvalidation.ts`）：

- 事实记录带生效章、结束章、读者/人物知情、可揭示时点和来源版本；`continuity.ts` 按章末和视角检查时效、冲突、别名与来源 hash，输出状态、关系连线、历史变化与可回溯引文；作者视角可另看全书档案和例外。
- 伏笔排期支持提前、延后、撤销、归档、恢复；写作只接收已获授权的线索和到期动作提示，回收条件仅给作者；确认回收必须逐字引用本书章节原句，后续修改使旧引文待复核。
- 返修影响清单核对首个变化附近的原文、事实原句、后章、相关人物、计划、伏笔与卷总结；影响判断基于现有记录与名称匹配，不穷尽隐含因果；写回后沿用版本保存、后章待复核与证据失效机制。

### 2.4 提示词工程与调用位置

Pagekin 的提示词分层（ADR 0049）：

- 内置模板清单 `src/services/builtin-prompt-templates.ts` 有 24 个任务条目，`EDITABLE_PROMPT_KEYS` 列出 20 个可编辑键；系统模板不开放编辑。设置页按这些可编辑键筛选。
- 实际写稿时，模板之外还拼入阶段指导、章节任务和材料；渲染顺序由 `PromptCatalog`、`BasePromptBuilder`/`ChapterPromptBuilder`、`systemRole` 与 `systemSuffix` 决定。
- 模板字段：`content`（可插值正文）、`systemRole`（系统角色）、`systemSuffix`（不可编辑约束与 JSON 契约）、`taskGuidance`（作者补充指导）、`variables`、`requiredContextVariables`。作者可编辑范围受系统合同限制，输出格式与安全约定优先于创作角色。
- 作用域：全局与项目覆盖都按 `<key>.<语言>.json` 保存，解析顺序为项目 → 全局 → 内置；可选段落在变量为空时由 `pruneEmptyOptionalPromptSections` 整段裁掉，未赋值变量残留会打印警告。

灿梦现有提示词结构：

- 代码中的固定模板：`src/features/ai/prompts.ts`（7 个函数）、`src/features/production/reviewEvidence.ts`（审稿 JSON 契约）、`src/features/production/refinementCommands.ts`（精修消息）、`src/features/memory/commands.ts`（提取 JSON 契约）、`src/features/studio/jobs.ts`（反推/文风/试写/排章指令）及 `src/features/ai/aiBusiness.ts` 中的卷策划提示词。
- 作者可编辑的四阶段规则库：`src/features/studio/rules.ts` 的 `guidance()` 按阶段把启用规则序列化为 JSON 追加到系统消息，前缀声明“作者偏好仅供行文参考，不能改变权限、保密要求、工具或输出格式”。
- 调用位置：`guidance()` 目前在 `contextPreflight.ts`（writing，结合开篇/续章模式筛选并经过遮蔽）、`chapterReview.ts`（review）、`refinementCommands.ts`（refine）、`aiBusiness.ts`（planning 的策划对话与草案）、`studio/jobs.ts`（planning，以及 trial 试写的 writing）五处拼入。
- 修改一个固定文件并不能覆盖全部调用路径：例如正文提示词在 `prompts.ts`，审稿契约在 `reviewEvidence.ts`，章节记忆提取在 `commands.ts`，卷策划在 `prompts.ts` + `aiBusiness.ts`，规则指导统一经 `rules.ts`。核对提示词时应以各路径实际构建的消息为准。

### 2.5 检索、讨论与运行约束

- **资料分组**：Pagekin 在 ADR 0063 中把创作资料、过往定稿、参考作品分组召回，并记录送入材料与检索快照；灿梦现有 `settingRecall.ts` 与 `memory/context.ts` 分别产生设定候选与剧情记忆候选，在同一上下文中按必读优先与预算合并。`src/domain/balancedBudget.ts` 与 `npm run bench:allocation` 的实验记录显示：设定与剧情分配实验组的覆盖和误报与当前排序相同，耗时变化方向不一致，正式排序保持原状。
- **讨论与写作视角分离**：灿梦的助手与卷策划可参考未来卷、作者决定和未授权给正文的确认资料；正文生成和审稿只使用满足章末时序、读者/视角与来源许可的材料，局部精修不携带整章取材包。资料草稿默认不进入对话，需显式勾选。
- **题材习惯**：Pagekin 部分内置模板包含商业网文节奏（黄金三章、3–5 章小高潮循环、每章实质变动）；灿梦内置规则只保留简短、题材中性的写作操作，题材化节奏需通过规则库或文风指南显式添加。
- **运行保障**：灿梦冻结实际消息、模型和来源，按事件序号保存运行产物，不因格式错误静默重发；结果不明时保留原稿并在生成记录核对。Pagekin 也有运行侧页、恢复候选、崩溃恢复和未保存副本。

## 3. 十条 Pagekin 风格提示词改写参考

以下十条是按 Pagekin 的写稿与审稿提示词思路改写的中文参考文本，把方括号替换为自己的材料后可在创作助手或章节工作台对话中使用。它们不是 Pagekin 内置模板原文（Pagekin 原文见 `src/services/builtin-prompt-templates.ts`），也不是灿梦当前已全部内置运行的提示词；灿梦当前规则库内置的是 `src/features/studio/rules.ts` 中的十条简短规则，见第 4 节。长稿需要明确提供对应范围，助手按相关性取到的片段不保证覆盖整章；未公开的答案不要填入给正文模型的指令。

### ① 从念头找到下一步 · 助手

~~~text
我的起点是「[一句念头]」。请用两三句复述你听到的核心吸引力，再指出一个会改变故事走向的空白。
一次只追问一件事。若我卡住，可以给两个走向，分别说明它会怎样改变人物选择和读者期待。
把我明确认可的、你提出的、我还没决定的分开。跳过的问题不用反复问。
我说“整理”时只收录讨论过的内容，保留我的关键措辞。没谈到的世界规则、人物经历和结局保持空白。
~~~

### ② 把世界规则变成可写的冲突 · 助手

~~~text
从已确认的[力量体系或社会规则]中挑出一条最能影响[人物]当前选择的规则。
沿着五个问题检查它。谁能使用、靠什么维持、谁承担代价、谁因它获益、它会在哪个具体场合阻碍主角？
每项注明已有依据或待定。只挑最关键的一处待定追问我。
若我同意试演，再提两个同一困境下的不同选择，写明各自会失去什么。试演的内容留在建议区。
~~~

### ③ 卷纲拆成连续三章 · 助手

~~~text
依据[已确认卷纲]和[上一章真正结束时的状态]，为接下来三章拟计划。预期每章[字数]字，允许保留待定。
每章一行，依次写出开场状态、视角、眼下目标、阻力、行动和结果、结束状态、留给读者的问题、一个可在正文核对的验收条件。
下一章从上一章造成的变化开始。单列需要作者补充的跳跃、同一件事重复写两遍的地方、按篇幅装不下的事件。
不把后续卷的秘密写进当章指令，不改已有卷纲。只出草案，等我选择。
~~~

### ④ 首章进入故事 · 本章想法

~~~text
本章要写[主角此刻最想办成的事]。从一个可观察的场面开始，让读者看到主角正在做什么、为什么偏偏今天要做。
只有当规则改变了人物的选择时，才让它通过这一选择显出来。读者暂时不需要的背景往后留。
写到[本章停止位置]收住。保留[希望留下的问题]。遵循本书节奏，不为制造刺激另加危机。只输出正文。
~~~

### ⑤ 续章防止重演上章 · 本章想法

~~~text
从[已获准引用的上章最后一个结果]之后开始。第一段写这个结果带来的新反应，略过读者刚读完的动作和说明。
本章必须实际完成[事件]。若要求交付，让读者看清交付的是什么、谁接到、交付后谁持有。若要求只达成约定，停在约定成立。
视角人物只能依据当时能感知或已获知的内容行动。传言仍保留来源，猜想获得新证据后才可以转为判断。
写到[结束状态]为止，不代写下一章。只输出正文。
~~~

### ⑥ 写前试排场景 · 助手

~~~text
只给我一份能检查的短细纲，最多六行。依据[已确认章计划]和[允许使用的上章交接]。
先标出前文已经完成的动作，接着逐场写出人物想要什么、碰到什么阻力、采取什么动作、结局比开头多了或少了什么。
最后列出仍应保留的未知信息与本章停止位置。若计划与现状冲突，指出冲突原句，留给我选择。
这份试排不建立新事实。只要求保持状态的地方不要硬加事故或损失。
~~~

### ⑦ 按原计划审一章 · 助手

~~~text
请检查文末提供的完整候选稿。先确认你拿到的开头和结尾，若只有节选，仅对节选负责。
按我给出的编号逐项核对，不合并、不另造目标。每行给出目标编号、正文短引、动作的实际后果、判断、最小修改建议。
正向事件用“已完成、明确未完成、证据不足”。有拒绝、推迟或相反结果才判明确未完成。仅未提及，标证据不足。
先比较事件主体、对象、动作、发生时间和结果。回忆、承诺、准备动作、错误对象或另一人的转述不能替代当章交付。
禁写项只报告实际越界的原句。伏笔另分“新埋、推进、已回收、未推进”，说明新获得了什么信息。
引文只能来自这版正文，找不到就留空。章纲只作检查清单。不要润色或改正文。
上章终态 [交接]
目标 [编号清单]
候选稿 [含段落编号的完整文本]
~~~

### ⑧ 只改选中的一处 · 助手

~~~text
本次操作为[替换选段 / 在选段后插写]。只解决[我勾选的问题]，沿用人物称呼、视角和叙述距离。
前文 [前一段]
选段 [本次允许处理的段落]
后文 [紧接着的下一段]
替换时只交付新选段。插写时只交付新增文字，在后文第一个动作发生之前停下，不要提前使用后面的台词。
读回衔接处，检查地点、在场人、道具归属是否能接上。若必须改到范围外才能成立，请停止改写，只指出需要我另行授权的位置。
~~~

### ⑨ 从自己的定稿归纳文风 · 助手

~~~text
从我提供的[几段本人定稿]观察叙述距离、句子节奏、对白潜台词、转场和情绪落点。
给出最多五条可直接用于下一章的写作建议。每条包含适用情形、具体做法、何时应当克制。
只保留跨样本稳定存在的技法。不要复刻原句、角色、情节或标志物，不要把出现次数变成配额。
另指出一处适合删去的解释性重复。保留人物有意重复、叙事留白和有辨识度的口头习惯。
~~~

使用时，把选中的条目写入现有「文风指南」，再在资料库单独开启正文引用许可。例如「当人物不愿回答时，保留一次停顿或一次回避动作。若对白已经传达犹豫，删掉紧跟其后的情绪解释」。这比笼统要求“去 AI 味”更容易检查。

### ⑩ 改了旧章以后核对后文 · 助手

~~~text
第[章号]章发生以下变更。[原文]改为[新文]。请先列出变更前后真正不同的状态，再检查我提供的[后续计划和可查原文]。
只列会受影响的条目，写出所查范围、来源章与原句、为何冲突、最小调整建议。区分已写成的事实、人物误解和未来计划。
若后文已有转折、回忆、梦境或不可靠叙述，注明依据。证据不够时保留为疑问。
未来计划可以建议换掉一句，已写正文只列复核位置。最后列出未覆盖的范围，等我确认。
~~~

**文本的使用位置。** ①～③、⑥～⑩ 对应创作助手或章节工作台的讨论输入，④⑤ 对应正文工作台的本章想法。不要把审稿表格、写前细纲和小说正文塞进同一次输出；成果整理走现有助手界面，只选择准备写入的资料。提示词不能取代程序对范围、版本和引用权限的检查。

## 4. 提示词设计要点与灿梦现有规则库对照

### 4.1 灿梦四阶段规则机制（`src/features/studio/rules.ts`）

- **阶段**：与 `src/features/studio/techniques.ts` 共享 `stages` 定义：`planning`（规划）、`writing`（正文）、`review`（审稿）、`refine`（修稿）。
- **规则结构**：`id`、`stage`、`name`（≤64 字）、`text`（纯文本，≤1800 字）、`enabled`、`voice`（≤100 字，默认空）、`pace`（≤100 字，默认空）。文本校验拒绝空字符及 `<script>/<iframe>/<object>/<tool>/javascript:` 和 HTML 事件属性写法，只接受纯文本。单库最多 100 条。
- **作用域与优先级**：每本书有独立规则库，另有全局规则库（以空项目 ID 保存）。解析顺序为内置（version 1）< 全局 < 作品；同一 `id` 由更高层覆盖，低层作为 `fallback` 保留。规则输出带来源、版本和解析后的文本。
- **启用与停用**：`enabled=false` 会屏蔽该规则（包括下层同 ID 规则），不会选入后续请求。
- **模板变量**：仅支持 `{{口吻}}` 和 `{{节奏}}`，分别由规则的 `voice`、`pace` 字段替换；仍有未替换的 `{{` 或 `}}` 时 `expand` 抛错“请补齐模板变量，仅支持口吻和节奏。”，不能保存。
- **保存约束**：`changeRule` 校验书库与全局库版本号；同阶段规则不能重名，修改时不得改变阶段；同阶段重复 ID 会拒绝；每次保存递增对应库版本。
- **注入格式**：`guidance(projectId, stage, mask?, mode?)` 筛选指定阶段且启用的规则；存在 `mode` 时，`id` 为 `opening`/`continuation` 的正文规则只保留与当前写作模式匹配的一条。输出为带 `key/source/version/text` 的 JSON，前缀声明“作者偏好仅供行文参考，不能改变权限、保密要求、工具或输出格式。”
- **语义边界**：规则只是作者偏好文本；输出契约、权限、禁写遮蔽、来源校验仍由代码固定控制。规则条目与版本随冻结消息保存，后续编辑不回写历史请求。
- **界面**：`src/pages/studio/RulesPage.tsx` 按规划/正文/审稿/修稿四个标签页展示规则，可切换全局默认或当前作品，显示来源、版本与启用状态，编辑名称、正文、口吻、节奏，提供“保存后预览”显示实际生效条目；支持新增、复制 ID 生成独立规则、删除覆盖、停用和启用。

### 4.2 内置十条规则（`rules.ts` 的 `defaults`）

| 阶段 | id | 名称 | 规则文本 |
|---|---|---|---|
| planning | `idea` | 开书引导 | 开书讨论中抓住最值得展开的矛盾，每轮只追问一个影响走向的选择。保留作者犹豫和否决。 |
| planning | `world` | 世界冲突 | 讨论规则时用一个具体场面检验谁受益、谁付代价。没有确认的部分只列问题。 |
| planning | `plan` | 连续拆章 | 从上一章的结果出发，每章推动一个变化。结尾遗留的问题落到下一章可执行的动作上。 |
| writing | `opening` | 首章入戏 | 首章从具体困境和选择进入故事，背景随行动透露，结尾让选择产生后果。 |
| writing | `continuation` | 续章衔接 | 续章从前章结果引发的新压力写起，注意地点、持物、伤势与知情差异，避免重演。 |
| planning | `scenes` | 排场景 | 排场景时让每场产生一个变化，以行动和后果接续，篇幅偏向关键选择。 |
| review | `goals` | 计划审稿 | 区分人物意图和已发生的行动。逐项对照章计划，证据不足就保留判断。 |
| refine | `local` | 局部精修 | 保留原有叙述距离与说话习惯。仅修改选区中的明确问题，保持首尾衔接。 |
| planning | `style` | 文风归纳 | 讨论文风时归纳句长、视角、对话和转场手法，避开特有实体、情节与原句。 |
| review | `impact` | 旧章核对 | 核对旧章时，区分回忆、伪装和事实冲突。只针对有依据的影响给出局部建议。 |

这些内置规则是第 3 节十条长参考文本的精简主题版本，并非逐字相同：例如长文本中的候选稿逐项举证、JSON 契约、具体句式示例由代码提示词和校验程序承担，规则库只保留可配置的短指导。

### 4.3 文风实验室与固定技法（`techniques.ts`、`jobs.ts`、`saveStyle`）

`src/features/studio/techniques.ts` 预置 10 条通用文风技法：

1. 用短句推进动作，把长句留给观察与停顿。
2. 以人物的具体选择代替情绪判断。
3. 对话之间穿插动作，省去重复的说话标签。
4. 感官描写一次只取一个鲜明细节。
5. 转场用空间变化或物件承接。
6. 把叙述限制在视角人物能感知的范围。
7. 让对话保留言外之意，避免复述背景。
8. 场景收尾留下一个可行动的问题。
9. 重大选择后留出短暂的反应段落。
10. 让环境变化表现时间流逝。

`src/features/studio/jobs.ts` 的当前实现：

- **style（文风归纳）**：输入可选本书有效定稿章节，或作者授权粘贴的样本；指令要求模型从 `techniques` 按从 0 开始的位置挑选至多四条最符合样本的技法，只返回 JSON `{"choices":[...]}`，不复述原文。该任务使用 `planning` 阶段规则指导。
- **作者选择与保存**：作者勾选技法后由 `rules.ts#saveStyle` 校验：索引为 0～9 的整数，至少 1 项、至多 10 项；去重后把所选技法文本以换行拼接，创建 `type: "style_guide"`、`status: "draft"`、标题为“我的文风技法”的资料文档。写入正文引用需在资料库单独确认许可。
- **trial（试写对照）**：将作者指定段落与所选技法文本送入模型，指令为“按给定技法试写该段，不添加事实。只返回 JSON `{"text":"试写段落"}`”；该任务追加 `writing` 阶段规则指导。A、B 两次试写使用同一输入，分别确认。
- **其他任务**：reverse（资料反推）与 plan（排章）等任务使用 `planning` 阶段规则指导；`jobs.ts` 在统一入口对模型请求追加 `guidance()`，任务记录保存在本机。
- 文风实验室的技法编号是固定通用操作，与 Pagekin `analyze_writing_style` 的自由维度分析不同；前者产生可勾选的编号建议，后者直接输出 10 个维度的风格档案与 3–6 条仿写建议。

### 4.4 与 Pagekin 提示词工程的机制对照

| 维度 | 书童 Pagekin 1.5.6 | 灿梦 6.5.0 现有实现 |
|---|---|---|
| 提示词规模 | 24 条内置模板，20 个可编辑键；写稿时再拼入阶段指导与材料 | 代码固定模板（`prompts.ts` 7 个函数等）+ 内置 10 条阶段规则 + 10 条固定文风技法 |
| 可编辑粒度 | 可覆盖整份模板正文（`content`）与作者补充指导；工具、格式与安全合同不可编辑 | 可编辑阶段化短规则文本（≤1800 字）与口吻/节奏变量；输出契约、权限和校验在代码中 |
| 约束与合同 | `systemSuffix`、`composePromptSystemRole` 固定系统合同优先 | 固定代码提示词、JSON schema 校验、`guidance` 前缀声明规则不覆盖权限与格式 |
| 变量机制 | `{{var}}` 通用插值 + 变量说明目录；`requiredContextVariables` 强制补齐 | 仅 `{{口吻}}`、`{{节奏}}`；保存时校验无残留变量；规则来源/版本随消息冻结 |
| 作用域 | 内置 < 全局 < 项目；按项目写作语言选择中/英模板 | 内置 < 全局 < 作品；按规则 ID 覆盖；界面与模板为中文 |
| 可选段处理 | `pruneEmptyOptionalPromptSections` 裁掉空标签与空段 | 代码模板按上下文构建结果拼接；必读资料缺失由 `requiredIssue` 拦截；规则变量缺值阻止保存 |
| 文风能力 | `analyze_writing_style` 10 维度自由分析，输出可迁移技法与仿写指南 | `techniques.ts` 10 条固定技法编号；模型选 ≤4，作者选 1～10 写入 `style_guide` 草稿；另可试写对照 |
| 审稿契约 | `consistency_check` 举证式 JSON，`pass/error/warning` | `reviewEvidence.ts` 冻结目标编号的举证式 JSON，`完成/明确未完成/证据不足` 与伏笔三态，程序校验引文与覆盖 |
| 冻结与追溯 | 模板解析与任务提示词按项目/语言解析；运行侧保留恢复候选 | 规则条目、版本、来源随实际系统消息快照保存；历史请求不因后续编辑变化 |

### 4.5 当前提示词调用入口

| 入口 | 作用 |
|---|---|
| `src/features/ai/prompts.ts` | 7 个提示词函数：检索计划、上下文包、章节正文、章节记忆、卷总结、卷策划对话、卷策划草案 |
| `src/domain/chapterWriting.ts` | `writingInstructions` 的 `opening`/`continuation`/`revision` 三段写作模式说明 |
| `src/features/production/contextPreflight.ts` | 组装正文消息：渲染上下文包、拼接章计划、注入已确认场景、追加 `writing` 阶段规则指导 |
| `src/features/production/chapterReview.ts`、`reviewEvidence.ts` | 冻结目标与段落、构造审稿消息、校验模型 JSON 证据、追加 `review` 阶段规则指导 |
| `src/features/production/refinement.ts`、`refinementCommands.ts` | 局部精修与定向复查的请求准备、范围校验、追加 `refine` 阶段规则指导 |
| `src/features/memory/commands.ts` | `extractMemory` 的结构化提取 JSON 提案提示词与作者确认流程 |
| `src/features/ai/aiBusiness.ts` | 卷策划对话/草案上下文与消息构建，追加 `planning` 阶段规则指导 |
| `src/features/studio/jobs.ts` | 资料反推、文风归纳、试写对照、排章批次的指令与 `guidance()` 注入 |
| `src/features/studio/rules.ts` | 规则库解析、变量展开、`guidance()` 输出与保存校验 |
| `src/features/studio/techniques.ts` | 10 条固定文风技法文本与阶段定义 |

## 5. 关键源码入口

Pagekin 链接固定到本次核对的提交，可在本地 `projects/web/临时文档/Pagekin/` 下按相同路径查看；灿梦使用相对路径链接指向工作区文件。

| 问题 | 书童 Pagekin | 灿梦 |
|---|---|---|
| 真实写稿时拼入哪些指令 | [起草命令](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/workflows/commands/generate-draft.command.ts) · [短细纲](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/shared/draft-short-outline.ts) · [模板取值顺序](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/prompt-catalog.ts) | [正文模板](../../src/features/ai/prompts.ts) · [候选生成](../../src/features/production/chapterProduction.ts) · [上下文预检](../../src/features/production/contextPreflight.ts) · [写作模式](../../src/domain/chapterWriting.ts) |
| 章节怎样衔接 | [计划字段](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/shared/blueprint-bridge-fields.ts) · [分批命令](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/workflows/commands/directory.command.ts) · [后续计划建议](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/shared/blueprint-continuity-suggest.ts) | [章计划](../../src/features/workbench/chapterPlanStore.ts) · [连续规划](../../src/features/studio/planning.ts) · [上游失效](../../src/features/production/dependencyInvalidation.ts) · [返修影响](../../src/features/studio/delivery.ts) |
| 如何查伏笔与目标是否兑现 | [任务筛选](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/shared/narrative-thread.ts) · [逐项校验](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/shared/chapter-goal-review.ts) · [原测试](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/shared/__tests__/chapter-goal-review.test.ts) | [记忆筛选](../../src/features/memory/context.ts) · [视角与预算](../../src/domain/factVisibility.ts) · [审稿证据](../../src/features/production/reviewEvidence.ts) · [伏笔排期](../../src/features/studio/schedule.ts) |
| 修稿怎样限制范围 | [审稿与复查](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/workflows/commands/review-chapter.command.ts) · [按勾选意见修稿](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/workflows/commands/refine-from-review.command.ts) · [合并界面](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/components/stage/chapter/MergeView.tsx) | [采纳事务](../../src/features/production/chapterAdoption.ts) · [局部精修](../../src/features/production/refinement.ts) · [精修请求](../../src/features/production/refinementCommands.ts) · [章节修订](../../src/features/production/chapterCommands.ts) |
| 作者可以配置什么 | [模板规则](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/docs/adr/0049-prompt-template-and-builder-contracts.md) · [阶段选模](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/shared/model-stage-routing.ts) · [阶段写作指导](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/shared/writing-skills.ts) | [模型方案](23-模型预设与使用方案.md) · [规则库](../../src/features/studio/rules.ts) · [文风技法](../../src/features/studio/techniques.ts) · [助手成果范围](../../src/shared/assistant.ts) · [联网资料范围](29-独立联网搜索.md) |
| 怎样导入、存稿和提取文风 | [导入](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/workflows/import-run-orchestrator.ts) · [文风取样](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/workflows/commands/analyze-style.command.ts) · [未保存副本](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/docs/adr/0062-keep-unsaved-edits-on-disk.md) | [导入拆章](../../src/features/studio/imports.ts) · [资料反推](../../src/features/studio/reverse.ts) · [文风实验室](../../src/features/studio/jobs.ts) · [章节草稿](../../src/lib/autoDraft.ts) |
| 规则/提示词如何冻结进请求 | [模板目录](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/prompt-catalog.ts) · [提示词构建器](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/prompts/prompt-builder.ts) · [内置模板清单](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/src/services/builtin-prompt-templates.ts) | [规则库](../../src/features/studio/rules.ts) · [审稿证据](../../src/features/production/reviewEvidence.ts) · [精修请求](../../src/features/production/refinementCommands.ts) · [提取契约](../../src/features/memory/commands.ts) |

Pagekin 仓库附 [GPL v3 许可文本](https://github.com/EthanYoQ/Pagekin/blob/ed9bb3562b63b4d658479a87a28e15f204cff314/LICENSE)，其源码与提示词模板仅作技术对照参考；灿梦的提示词、规则与校验逻辑为独立实现。
