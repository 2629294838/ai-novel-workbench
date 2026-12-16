# 19 - SQLite 书库与可靠任务

本文说明当前本机 SQLite 书库、命令模型、持久事件、后台章后任务、备份快照与项目包导入导出的实现。数据字段与索引的完整清单见 [03-数据存储设计](03-数据存储设计.md)，作者流程见 [09-核心业务流程](09-核心业务流程.md)，在写作品保护见 [17 · 在写作品保护与数据一致性](17-在写作品保护与数据一致性.md)，能力矩阵见 [15-当前能力矩阵与开发导航](15-当前能力矩阵与开发导航.md)，连续创作和界面说明见 [36 · 连续创作](36-连续创作与交付.md)、[37 · 创作工作台界面](37-创作工作台界面实现.md) 及 [README](../../README.md)。

## 1. 数据目录与主库

- 数据目录由 `apps/service/devControl.ts` 解析：优先使用环境变量 `WORKBENCH_HOME`，否则为 `~/.ai-novel-workbench`。目录中存放主库 `library.sqlite`、`backups/` 备份目录、`backup-settings.json` 备份设置与 `providers.json` 模型配置。
- 数据库使用 Node.js 24 内置的 `node:sqlite`（`DatabaseSync`），不依赖额外原生数据库模块；`package.json` 要求 Node.js `>=24.12.0`，开发入口通过 `--disable-warning=ExperimentalWarning` 过滤该内置模块的实验提示。
- `apps/service/sqlite.ts` 的 `BookDatabase` 以 `0700` 权限创建数据目录，正常打开时执行 `PRAGMA busy_timeout=3000`、`PRAGMA foreign_keys=ON`、`PRAGMA journal_mode=WAL` 与 `PRAGMA synchronous=FULL`，并执行一次 `BEGIN IMMEDIATE; ROLLBACK` 确认写锁可用。只读快照以 `readOnly` 打开，仅执行完整性与结构校验。
- 作品域共有 18 张业务表：`projects`、`volumes`、`documents`、`chapters`、`chapterGroups`、`chapterVersions`、`contextPacks`、`generationRuns`、`contextSnapshots`、`productionRuns`、`runArtifacts`、`candidates`、`adoptionReceipts`、`workspaceDrafts`、`postAdoptionTasks`、`volumePlanningSessions`、`chapterPlans`、`storyFacts`。
- 每张业务表采用 `STRICT` 表：主键 `id`、`payload` JSON 文本（带 `json_valid(payload)` 与 `id` 一致性检查），以及由 `projectId`（`chapterVersions` 使用 `chapterId`）计算出的存储列 `owner`，通过延迟外键级联删除。表上建立归属索引与常用查询字段的表达式索引；`chapterPlans.chapterId`、`volumePlanningSessions.volumeId`、`adoptionReceipts.candidateId` 带唯一索引。
- 另有 `saveReceipts`、`executions`、`runEvents` 三张可靠写入与运行日志表；记忆、设定、向量、助手和创作专题各自通过 schema 2～6 增加专用表（见第 3 节）。`sqlite.ts` 的适配器只开放有限查询字段 `projectId/volumeId/chapterId/candidateId/targetId/status/updatedAt`，并在写入时校对 `volumeId`、`chapterId`、`targetId`、`memoryDocumentId`、`summaryDocumentId`、`outlineDocumentId`、`contextPackId`、`candidateId`、`runId` 的归属，阻止跨作品引用，更新时要求 `owner` 一致。
- 每次打开都执行 `verifyDatabase`：`PRAGMA user_version` 必须在 1～6 之间，`integrity_check` 必须为 `ok`，`foreign_key_check` 必须为空，并按当前版本检查全部必需表可读；任何一项失败都会关闭连接并停止写入。

## 2. 事务与写入串行化

- `BookDatabase.transact` 使用 `AsyncLocalStorage` 区分作品的当前书库和当前事务。进入写事务时使用 `BEGIN IMMEDIATE`，读事务使用 `BEGIN`；同一事务上下文内的嵌套领域操作直接加入外层提交，不会重复开启连接。
- 同一书库的所有事务通过内部 Promise 队列串行化，避免异步操作在单个 `DatabaseSync` 连接上交错；提交前同步设定数据并执行 `COMMIT`，发生异常时回滚并释放队列。领域事务内不执行模型、网络或文件读写；模型请求先在冻结事务写入快照，再在事务外访问上游，结果通过新的短事务落库。
- 服务端每个请求在 `Workspace.run` 中绑定当前书库上下文，书库关闭前等待所有进行中的事务完成。WAL 模式下主库旁的 `-wal`/`-shm` 文件属于活动数据库的一部分，备份与恢复必须通过应用的备份接口或快照文件进行。

## 3. schema 6 与升级前快照

- 空目录首次启动在 `BEGIN IMMEDIATE` 中创建 schema 1 的全部业务表、回执表与执行日志表，并依次完成后续迁移，最终停在 `PRAGMA user_version=6`。若数据目录中已存在非空数据库但版本为 0，则拒绝打开，避免把无法识别的文件当成新库。
- 版本演进：

| schema | 新增内容 |
|---|---|
| 1 | 18 张作品业务表、`saveReceipts`、`executions`、`runEvents` |
| 2 | `memory_clock`、`memory_jobs`、`entities`、`aliases`、`evidence`、`fact_versions`、`knowledge_events`、`threads`、`dependencies`、`passages`，以及可重建的 FTS5 表 `passage_fts`（运行环境不支持 FTS5 时省略） |
| 3 | `vector_jobs`、`embeddings` 与来源变化触发器 |
| 4 | `setting_preferences`、`setting_rules`、`setting_passages`、可选 `setting_fts`，为 `vector_jobs` 增加 `settings` 列并设置锚点触发器 |
| 5 | `assistant_data`，保存助手会话、决定与确认回执 |
| 6 | `studio_data`，保存卷章板、场景、伏笔排期、作者例外、作品规则、导入暂存、回收站等专题记录 |

- `studio_data` 以 `kind`、可空 `project`（外键级联删除）、生成列 `scope = coalesce(project,'')` 与 `key` 唯一定位，`payload` 校验为合法 JSON；删除作品时触发器清理 `kind='imports'` 且指向该作品的已发布导入暂存记录。
- 已存在的 schema 1～5 数据库在升级前由 `apps/service/memorySchema.ts` 的 `backupBeforeUpgrade` 创建快照：使用 `VACUUM INTO` 写入 `backups/` 下的临时文件，设为 `0600`，以只读方式重新打开并运行 `verifyDatabase`，计算文件 SHA-256 后重命名为 `manual-<时间戳>-<哈希>.sqlite`。快照命名属于手动类型，不参与自动轮转；升级失败时保留原库与原快照。各版本迁移在独立写事务中完成并核对结果，迁移结束后再次执行完整性检查。

## 4. 书库命令模型与错误映射

- 页面通过 `POST /v1/workspace/:name` 调用 `src/features/storage/commands.ts` 的白名单命令，服务端不暴露任意 SQL、表名或原始表读写。未知命令返回 404 `endpoint_missing`；请求体为 `{args, requestId?}`，参数最多 12 个，`null` 会还原为 `undefined`。
- `apps/service/workspace.ts` 对 `createProject`、`saveChapter`、`saveDraft`、`saveCandidateEdit`、`adoptChapterCandidate`、`restoreVersion`、`importPackage` 等入口额外做 Zod 结构校验，其余业务规则由共享领域函数再次校验。
- 分发策略区分三类：AI 相关命令（如 `prepareChapter`、`prepareChapterReview`、`prepareRefinement`、`summarizeChapterMemory`、`generateVolumeSummary`、`extractMemory`、`completePlanning`）在内部自行组织冻结与写入事务，通知执行器后立即返回；`saveDraft`、`saveCandidateEdit`、`adoptChapterCandidate` 自带事务，采纳后触发一次章后任务扫描；其余命令由服务端按前缀判断读写（`get/list/read/check/count/preflight/load/running/pack/projectPackage/manuscript` 视为只读），写入类包在 `books.transact` 中执行。`deleteProject` 提交后通知向量执行器中止该作品任务。
- 创作专题使用 `POST /v1/workspace/studio/:action`，按 `src/features/studio/operations.ts` 的 `studioOps` 白名单分发；读取动作在只读事务中执行，`startJob` 不占用书库事务，其余动作在写事务中执行。助手操作走独立的 `POST /v1/workspace/assistant`。`GET /v1/workspace/version` 返回“服务实例 UUID + SQLite `total_changes()`”；前端 `liveQuery` 轮询该值，发现变化后重新查询并在页面可见时每 800 毫秒、隐藏时每 4 秒检查一次。
- 命令错误按类型映射：书库命令中业务拒绝返回 409 或 422，取决于消息是否包含“更新、变化、过期、冲突、其他页面、已处理、已修改”等冲突语义，其余受控错误返回 422，未知内部异常返回 500 并附带通用提示；`saveChapter` 冲突响应附带当前章节对象供界面并排核对。专题命令与助手命令的业务错误返回 422，未知异常使用通用提示，不向客户端泄漏底层文件系统错误。

## 5. 保存回执与执行事件表

- `saveReceipts` 保存 `id`（即 `requestId`）、参数摘要 `digest`、章节外键与结果 `revision`。前端对 `saveChapter` 生成随机 `requestId`，遇到 `offline` 传输错误会用同一 ID 重发一次。服务端在同一写事务中先查回执：存在时要求参数摘要相同且章节修订仍等于回执记录值，匹配则直接返回章节，摘要或修订不符返回“提交与当前版本冲突”；不存在时执行 `saveChapter` 并写入回执，避免应答丢失造成重复版本。
- `executions` 以幂等令牌 `token` 为主键，保存参数摘要、唯一执行标识 `execution`、`recordId`（外键指向 `productionRuns`，级联删除）与最新检查点 JSON。创建模型运行前，`Workspace.begin` 以 `INSERT OR IGNORE` 写入记录；令牌已存在即返回 409 `conflict`，确保同一尝试不会向供应商发出第二次请求。
- `runEvents` 以 `(execution, seq)` 为主键保存每个事件帧，外键级联自 `executions`。`Workspace.frame` 先插入事件，再按“距上次进度超过约 300 毫秒或收到 `end` 帧”的节流更新 `executions.checkpoint`，并把检查点异步持久化到对应 `productionRuns` 与 `RunArtifact`；写入失败或关闭期间失败的记录进入失败集合，随后由读取方按待核对处理。
- `Workspace.archived(projectId, runId, attemptId)` 读取带 `recordId` 的执行记录，从已存检查点出发按序重放后续 `runEvents`，用于内存执行表被清理或服务重启后返回终态检查点，并作为启动恢复时重建未完成运行的依据。

## 6. 章后任务与租约

- `postAdoptionTasks` 记录每章当前正文版本的 `chapter_memory` 任务，字段包括 `status`（`pending/running/succeeded/failed/stale/verify`）、来源 `sourceRevision` 与 `sourceContentHash`、`attemptId`、`leaseUntil`、`dispatched`、`automatic`、`attempts`、`outputDocumentId` 与归档标记。`listPostAdoptionTasks` 展示前通过 `writingRules.ts` 的 `taskState` 把租约过期且未派发的 `running` 任务视为 `pending`，把已派发或派发不明的过期任务视为 `verify`。
- `src/features/production/chapterMemoryTasks.ts` 的 `ensureChapterMemoryTask` 保证每章当前正文只保留一个有效任务：同一修订与哈希、状态不为 `stale` 且（未成功或已绑定当前记忆文档）的任务被复用；正文变化时把其余活动任务（`pending/running/failed/verify`）标为 `stale`，没有可复用任务时新建待办。手工保存记忆后 `completeChapterMemoryTask` 把对应任务标为 `succeeded` 并绑定输出文档。采纳候选时仅在候选没有精修修订记录、任务仍为待办且服务端解析得到 `chapter_summary` 预设时把任务标为 `automatic`；手工保存只登记待办，导入项目包会把 `automatic` 置为 `false`。
- 领取与执行由 `src/features/production/postAdoption.ts` 的 `runChapterMemoryTask` 完成：
  1. 在写事务中校验任务归属、状态与来源章节；自动调度要求 `automatic` 为真且状态为 `pending`；`verify` 状态只有携带匹配 `attemptId` 的人工核对重试才能继续；来源章节的修订或内容哈希不匹配时任务转 `stale`；已有有效输出时直接返回。通过检查后写入新 `attemptId`，`attempts` 加一，状态置为 `running`，`dispatched` 置为 `false`，租约设为当前时间加 90 秒。
  2. 执行期间每 30 秒（`LEASE_MS / 3`）调用一次 `markDispatch`：核对任务仍归本次尝试、租约未过期、章节同步变化，把 `dispatched` 置为 `true` 并续期 90 秒，同时返回来源引用快照；该标记与冻结运行时的来源列表在同一事务提交。
  3. 运行使用 `logicalRunId = task.id` 与 `attemptId = task.attemptId`，任务类型为 `chapter_summary`。终态事务再次核对租约、尝试编号与章节修订、哈希、正文、标题、卷和章序均未变化，然后更新或创建章节记忆文档、绑定章节记忆指针，并把任务置为 `succeeded`，清除租约与错误信息；记忆内容变化时从该文档节点递归失效后续派生物。
  4. 失败时若仍拥有任务，结果不明（`UncertainRun` 或非受控 `AIError/DOMException`）转 `verify`，明确的模型或取消错误转 `failed`，均清除租约。过期租约或来源变化产生的迟到结果不能提交。
- 服务端 `Workspace.resume` 与每 5 秒定时器调用 `drain`，最多同时执行 2 个任务，仅领取 `automatic` 为真且 `taskState` 为 `pending` 的任务；手动执行通过 `runChapterMemoryTask` 命令触发。`finishUncertainTask` 把已核对的 `verify` 任务结束为 `stale` 且记录未重发说明；`finishVerified` 用于把结果待核对的模型运行结束为 `interrupted`；`endMemoryTask` 仅允许结束 `pending` 或 `failed` 任务并置为 `stale`。`src/features/production/history.ts` 管理归档：运行存在 `queued/running/verify` 或待处理候选时不能归档，章后任务只在 `succeeded` 或 `stale` 后可归档，取消归档不检查这些条件；归档标记只影响列表展示，不删除请求、快照或采纳凭证。

## 7. 记忆有效性、失效与复核联动

- `src/domain/writingRules.ts` 的 `validMemory(doc, owner, before)` 判定章节记忆是否可用：文档必须是章节当前 `memoryDocumentId` 指向的 `chapter_memory`，`sourceRefs` 必须恰好有一条章节来源且指向本章；来源哈希必须等于章节当前 `contentHash`；文档与章节同作品、同卷；章节在目标章之前；文档未过期、未归档且正文非空。`eligible` 同时用于上下文构建的早期路径。
- 该判定用于章节列表的记忆状态（`missing/valid/stale`）、上下文预检中的上章交接检查、卷完成门槛、卷内有效记忆计数以及采纳前预检。正文修改后旧记忆文档仍可能保留指针，但校验结果为失效，直到重新总结并绑定新内容。
- 失效传播由 `src/features/production/dependencyInvalidation.ts` 递归完成：从章节、记忆文档或卷出发，把所有 `sourceRefs` 可达的文档标为 `stale`；卷总结另有 `invalidateVolumeSummary` 处理章节集合或顺序变化。章节内容修改、采纳替换、删章、调序和事实变更会同时登记新任务、标记后续章节 `needs_review` 并使相关派生资料失效；这些标记不会自动改写后文，具体保护逻辑见文档 17。

## 8. 断线、崩溃与启动恢复

- 浏览器关闭标签页不会停止已提交到本机服务的生成与章后任务；断开 SSE 只中断该页面的观察，重新打开后通过检查点与事件游标续读。连续失败或结果不明时客户端把本次尝试转为 `verify` 或提示“结果待核对”，不会新建上游请求。
- 服务正常关闭时先停止接收和内存运行，再等待正在执行的任务、事件写入与备份退出快照完成，最后关闭数据库。启动时 `Workspace.resume` 扫描仍为 `running` 且带尝试编号的模型运行：从 `executions` 与 `runEvents` 重建检查点，若已得到终态则继续落库，若仍为运行中或无法重建则标为待核对；同时把 `memory_jobs.extraction='running'` 重置为 `failed`，恢复向量与助手任务并调用一次章后任务扫描。
- 对于没有持久日志记录的运行，重启后同样进入待核对；`verify` 状态不会自动重发。SQLite 本身的写入由 WAL、`synchronous=FULL`、显式事务与完整性检查保护，事务中途失败回滚；启动完整性失败时服务拒绝写入，应保留原目录与 WAL 文件，用经过校验的备份恢复。

## 9. 多标签与单实例约束

- 同一服务的 `X-Local-Session` 令牌在内存中生成，每个页面会话独立建立但指向同一服务。多标签通过 `/v1/workspace/version` 轮询感知数据变化；编辑副本、候选编辑、正式保存、计划和卷都以 `expectedRevision`、`stamp` 或版本号做乐观并发控制，旧标签写入会被拒绝并保留冲突副本，不会覆盖较新内容。
- 同一书库只应由一个本机服务进程打开。开发模式通过用户、项目路径与书库目录派生的私有控制通道互相发现，`npm run dev` 启动前先停止旧实例，端口探测发生在打开书库之前；分端调试时会通知另一端一起停止；生产 `npm start` 需在自身终端停止。SQLite 的写锁、WAL 与 schema 校验会在多进程或版本不符时拒绝继续，不应在同步盘上让多个服务同时打开同一个活动数据库。

## 10. 旧版 Dexie 兼容与旧书复制

- 浏览器仍保留 Dexie 数据库 `ai_novel_workbench`（schema 6，共 19 个对象仓库，含旧版 `aiConfigs` 和 18 类作品对象），用于读取、导出、改名和删除旧书，以及保存旧连接配置。`package.json` 的 `#workbench-db` 在 Node 环境指向 `apps/service/sqlite.ts`，在浏览器构建中指向 `src/features/storage/db.ts`；共享领域命令因此可按环境执行。`__LEGACY_TEST__` 仅是隔离兼容环境注入的编译常量，正常页面的服务请求失败不会回退到 Dexie。
- “我的作品 → 浏览器旧作品”在浏览器支持 `indexedDB.databases()` 时先探测数据库是否存在，避免首次探测与建库冲突；支持导出旧版项目包、直接把单本旧书复制到本机书库、重命名与确认删除。复制通过旧库导出项目包再调用 `importPackage`，生成新的作品与实体 ID，两份数据互相独立；旧库删除不影响本机副本和备份。
- 旧配置 `aiConfigs` 与服务预设分开：迁移需用户确认并完成凭据写入与连接测试，删除旧配置只清理当前浏览器记录，不影响服务预设、方案与书库。旧书与待同步副本仍受浏览器站点数据清理影响，未自动批量搬迁到 SQLite。

## 11. 备份快照、轮转与管理

- `apps/service/backups.ts` 的 `Backups` 管理 `WORKBENCH_HOME/backups`。创建快照使用 SQLite 在线备份 API（`node:sqlite` 的 `backup`）写入同目录临时文件，权限设为 `0600`，以只读方式打开副本、切换 `journal_mode=DELETE` 并执行 `verifyDatabase`，计算 SHA-256 后原子重命名为 `<auto|manual>-<13位毫秒时间>-<64位哈希>.sqlite`。任何一步失败都会保留已有快照并记录错误，不发布半成品；并发请求共享进行中的备份，手动请求在自动请求之后串行执行。
- 自动备份在非空书库（`projects`、`assistant_data`、`studio_data` 至少一行）且 `total_changes()` 相比上次记录发生变化时触发，每 10 分钟检查一次，正常停机时补做一次。自动快照轮转规则保留最近 7 天每天一份与更早 4 周每周一份，超过 35 天的过期；手动快照保留到作者主动删除。自动快照改名后文件名前缀不变，仍按原周期轮转。
- 备份设置存放在 `WORKBENCH_HOME/backup-settings.json`，内容为 `{automatic: boolean, labels: Record<文件名, 标签>}`，使用 `0600` 临时文件原子替换写入；读写异常会保留已有快照并按默认自动策略提示。暂停自动备份同时关闭定时与退出备份，但仍可创建手动快照。标签独立于快照内容，改名不改变校验哈希。
- 接口：`GET /v1/workspace/backups` 返回 `items`（`id/kind/createdAt/label`）、`automatic` 与 `error`；`POST` 创建手动快照；`PUT` 提交 `{automatic}` 或 `{id,label}`（空标签恢复默认）；`DELETE` 提交 `{id}`。标识必须匹配快照文件名正则且实际为普通文件，拒绝目录、符号链接或任意路径；损坏的快照仍可单独删除；`/v1/health` 提供 `backup_management` 能力。
- `POST /v1/workspace/restore` 接受 `{id, projectId?, ideaId?}`：先核对文件名中的 SHA-256 与实际文件一致，再以只读 `BookDatabase` 打开并校验 schema、完整性与外键。未指定对象时返回快照内作品列表与自由构思列表；指定 `projectId` 时从该快照导出单本项目包并导入当前书库，生成新 ID 且标题追加“（恢复副本）”；指定 `ideaId` 时把无作品归属的自由构思复制为新会话，标题追加“（恢复副本）”，消息重新分配 ID，不恢复命令、范围、权限与执行状态。两类恢复都拒绝同时提交，均不覆盖原作品、旧书或既有快照。

## 12. 项目包 v5 导入导出

- `src/features/storage/exportProject.ts` 在单个只读事务中导出作品、卷、资料、章节、分组、版本、计划、事实、运行证据、快照、候选、回执、草稿、任务与卷策划会话，写出 `version: 5`；可选附加 `studio` 创作专题记录、`assistant` 会话与决定、`settings` 正文引用许可和 `knowledge` 审核历史。项目包不包含模型预设、凭据、搜索密钥、向量及其启用授权。
- 服务端 `Workspace` 的 `validatePackage` 先核对版本为 1～5、作品标识与标题存在、所有数组条目具有唯一且非空的 `id`、显式 `projectId` 与包内作品一致；页面还限制上传文件不超过 64 MB，接口请求体上限同为 64 MiB。每次导入都分配新作品 ID，并重映射全部实体、章节、卷、来源引用、快照、任务、候选与设置关联。
- 导入时把缺失的来源引用收集到 `project.importIssues`；上下文的派生记忆索引清空；运行产物中的审稿结果丢弃以便重新核对；未终态运行转为 `interrupted`；候选与精修记录保留文本但精修标记为只读；章后任务一律关闭自动调度，运行中任务仅在 `dispatched === false` 时退回 `pending`，否则转 `verify`，并清除尝试编号与租约。
- 创作专题导入只恢复作品记录：卷章板、场景、排期、作者例外与规则重新映射并停用旧权限和执行状态，回收站按文本重建；助手只导入可携带的会话与决定，卷内会话消息清空并重建默认取材范围；知识历史与设定许可按新实体 ID 重映射，失联项留待核对。

## 13. 单章回收站与整卷、整书删除

| 操作 | 行为与保留范围 |
|---|---|
| 单章删除 | `deleteChapter` 在写事务中核对作品、修订号和卷可写，拒绝存在 `queued/running/verify` 运行或运行中、待核对章后任务的章节；先把章节、全部版本、分组、计划与草稿写入 `studio_data` 的 `trash` 记录，再使派生资料与卷总结失效、归档章节记忆、作废待采纳候选、把该章任务标为 `stale`、标记后续章节待复核，删除章节及分组、版本、计划、草稿，保留运行历史、快照与候选记录。 |
| 回收站恢复 | `src/features/studio/delivery.ts` 的 `restoreDeleted` 可恢复原章或另存副本。恢复原章要求原 ID 未被章节、计划或草稿占用，重新分配冲突的章节编号，修订号加一，标记 `needs_review` 并清空记忆指针，恢复分组、版本、计划与草稿，重建记忆任务、标记后文待复核并使卷总结过期；恢复副本创建新章节。彻底删除 `purgeDeleted` 要求逐字输入章名，并仅在该章 ID 已无章节或计划时清理伏笔排期与卷章板卡片；其他历史请求和快照另行管理。 |
| 整卷删除 | `volumeRemoval.ts` 先计算受影响对象的指纹并统计章节、版本、资料、计划、副本、消息、候选与规则数量；确认时核对指纹并拒绝存在 `queued/running/verify` 运行或处于 `running/verify` 的章后任务的卷。事务内递归失效派生资料，将关联事实标为 `needsReview` 并清除卷归属，标记后续章节待复核，作废待采纳候选，删除卷内章节、版本、分组、计划、草稿、章后任务、资料、卷策划会话与专题排期/场景/板卡，最后删除卷并重选当前卷；保留运行记录与采纳回执，不经过单章回收站。 |
| 整书删除 | `deleteProject` 在服务端模式下拒绝仍有未决运行、`verify` 任务或运行中/待核对章后任务的作品；通过后在同一事务删除 18 张业务表中属于该作品的记录，SQLite 外键级联清理记忆、设定、向量、助手、创作专题数据及已发布导入暂存；不删除浏览器旧书与备份，无法从单章回收站恢复。 |

## 14. 当前边界

- 书库、备份和模型配置都是本机明文文件，不包含加密存储、跨设备同步或异地自动备份；SQLite 快照包含当时全部作品与运行数据，分享前需自行检查隐私。
- 浏览器旧书不会自动迁移到 SQLite，只支持按单本复制或从 JSON 项目包导入；旧书、旧连接与待同步副本仍随浏览器站点数据清理而丢失。
- 单实例设计不允许在同步盘上用多个服务同时打开同一活动数据库；SQLite 事务保护领域数据提交，但不能替代停止服务后的快照备份，也不验证实体磁盘故障。
- 项目包单文件上限 64 MB，不携带向量和模型配置；运行记录、历史版本与手动快照会持续增长，需要关注数据目录磁盘占用。界面交互与移动端布局限制见文档 36、37 与 README。
