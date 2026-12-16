import { z } from "zod";
import { excludedFields, extraFields, parameterError, requestHeaders } from "./relay.ts";

export const kinds = ["chapter_generation", "chapter_review", "chapter_refine", "planning_chat", "planning_draft",
  "retrieval_plan", "chapter_summary", "volume_summary", "creative_chat", "creative_draft"] as const;
export const labels = {
  chapter_generation: "章节正文", chapter_review: "单章审稿", chapter_refine: "局部精修", planning_chat: "策划对话", planning_draft: "策划草案",
  creative_chat: "创作助手对话", creative_draft: "创作成果整理",
  retrieval_plan: "检索计划", chapter_summary: "章节记忆", volume_summary: "卷总结",
};
export type Kind = typeof kinds[number];
export const profileId = z.union([z.uuid(), z.enum(["default", ...kinds])]);
export type ProfileId = z.infer<typeof profileId>;
export const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const count = z.int().min(0).max(1_000_000_000);
const parameters = (parse: (raw: string) => unknown) =>
  z.string().max(8192).refine(value => !parameterError(parse, value));

export const settingsSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  baseUrl: z.string().trim().max(512).refine(value => {
    try {
      const u = new URL(value);
      return !u.username && !u.password && !u.search && !u.hash && !/\/chat\/completions\/?$/.test(u.pathname) &&
        (u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)));
    } catch { return false; }
  }),
  model: z.string().trim().min(1).max(200),
  temperature: z.number().min(0).max(2),
  maxTokens: z.int().positive().max(1_000_000),
  contextWindow: z.int().positive().max(10_000_000),
  supportsStreaming: z.boolean(),
  reasoningEffort: z.string().trim().regex(/^[\w-]{0,40}$/).default(""),
  extraBody: parameters(extraFields).default(""),
  excludeBody: parameters(excludedFields).default(""),
  tokenLimitParam: z.enum(["max_tokens", "max_completion_tokens"]).default("max_tokens"),
  omitTemperature: z.boolean().default(false),
  timeoutMs: z.int().min(10).max(3_600_000).default(900_000),
  idleTimeoutMs: z.int().min(10).max(3_600_000).default(300_000),
  storage: z.enum(["system", "session"]),
  projectId: identifier.optional(),
});
export const putSchema = settingsSchema.extend({
  apiKey: z.string().trim().max(4096).regex(/^[^\r\n]*$/).optional(),
  extraHeaders: parameters(requestHeaders).optional(),
  expectedVersion: z.int().nonnegative().optional(),
});
export const discoverSchema = putSchema.pick({
  baseUrl: true, apiKey: true, extraHeaders: true, projectId: true, storage: true,
  expectedVersion: true,
}).extend({ storage: settingsSchema.shape.storage.default("session") });
export type DiscoverInput = z.input<typeof discoverSchema>;
export const catalogSchema = z.object({
  models: z.array(settingsSchema.shape.model).min(1).max(10000),
  baseUrl: settingsSchema.shape.baseUrl,
});
export type Settings = z.infer<typeof settingsSchema>;
export type SaveProvider = z.input<typeof putSchema>;
export const publicSchema = settingsSchema.extend({
  id: profileId, version: z.int().positive(), hasKey: z.boolean(), hasExtraHeaders: z.boolean().optional(), restoresSystem: z.boolean().optional(),
}).strip();
export type Profile = z.infer<typeof publicSchema>;

export const planSchema = z.strictObject({
  id: z.uuid(), version: z.int().positive(), name: settingsSchema.shape.name,
  defaultId: profileId, overrides: z.partialRecord(z.enum(kinds), profileId),
});
export const editPlanSchema = planSchema.omit({ id: true, version: true }).extend({
  expectedVersion: z.int().nonnegative(),
});
export const selectionSchema = z.strictObject({
  mode: z.enum(["single", "plan"]), singleId: profileId.optional(), planId: z.uuid().optional(),
});
export const selectSchema = z.strictObject({
  mode: selectionSchema.shape.mode, id: profileId.nullable(), expectedRevision: z.int().nonnegative(),
});
export const librarySchema = z.object({
  profiles: z.array(publicSchema), plans: z.array(planSchema), selection: selectionSchema,
  revision: z.int().nonnegative(),
});
export type Plan = z.infer<typeof planSchema>;
export type EditPlan = z.infer<typeof editPlanSchema>;
export type Selection = z.infer<typeof selectionSchema>;
export type Library = z.infer<typeof librarySchema>;

export function planProfiles(plan: Pick<Plan, "defaultId" | "overrides">) {
  return new Set([plan.defaultId, ...Object.values(plan.overrides)]);
}

export function resolveProfile({ selection, profiles, plans }: Library, kind: Kind) {
  const plan = plans.find(p => p.id === selection.planId);
  const id = selection.mode === "single" ? selection.singleId : plan?.overrides[kind] ?? plan?.defaultId;
  return profiles.find(p => p.id === id);
}

export function removalBlock({ selection, plans }: Library, type: "single" | "plan", id: string) {
  if (type === "plan") return selection.mode === "plan" && selection.planId === id
    ? "当前方案正在生效，请先切换到其他方案或单模型模式。" : "";
  const reasons: string[] = [];
  if (selection.mode === "single" && selection.singleId === id) reasons.push("当前单模型正在使用此预设，请先切换。");
  const names = plans.filter(plan => planProfiles(plan).has(id)).map(p => "「" + p.name + "」");
  if (names.length) reasons.push("请先在" + names.join("、") + "中更换此预设。");
  return reasons.join("");
}

export const commandSchema = z.strictObject({
  runId: identifier, attemptId: identifier, idempotencyKey: identifier, targetId: identifier,
  kind: z.enum(kinds), providerId: profileId, providerVersion: z.int().positive(),
  messages: z.array(z.strictObject({ role: z.enum(["user", "assistant", "system"]), content: z.string() })).min(1).max(2000),
  maxTokens: z.int().positive().max(1_000_000),
});
export type Command = z.infer<typeof commandSchema>;

export const errorText = {
  invalid: "请求参数无效，请检查连接地址、任务与高级参数。",
  session: "本机会话已失效，请刷新后重试。",
  offline: "本机服务不可用，请重新连接后核对保存状态。",
  vault: "系统凭据库不可用或未能验证写入。可明确选择仅本次服务使用。",
  provider: "连接不存在、已更新或不适用于此任务，请重新检查 AI 配置。",
  in_use: "仍在使用中，请先切换当前配置或解除方案引用。",
  stale: "配置已在其他页面更新，请刷新后重新操作。",
  context_overflow: "输入与预留输出超过模型窗口。",
  conflict: "相同请求编号对应了不同内容，请核对原运行。",
  endpoint_missing: "当前本机网关不支持此接口，请更新或重启网关后刷新页面。",
  missing: "服务中没有这次执行，请核对已有结果，未自动重发。",
  busy: "本机运行容量已满，请稍后再试。",
  auth: "模型服务拒绝访问，请检查连接凭据和模型权限。",
  rate_limit: "模型服务限流，请稍后重试。",
  idle_timeout: "上游长时间无数据，已停止等待。",
  timeout: "超过本次请求总时限。",
  cancelled: "已停止生成。",
  length: "达到输出上限，已保留部分内容。",
  content_filter: "模型因内容过滤停止输出。",
  interrupted: "模型连接中断或缺少结束标记，已保留部分内容。",
  invalid_response: "模型响应格式异常或内容为空。",
  models_unavailable: "该地址没有返回兼容的模型列表，请核对 Base URL 或手动填写模型。",
  search_auth: "搜索服务拒绝访问，请核对独立搜索密钥和额度。",
  search_key: "请先配置当前搜索服务的密钥，或选择免密钥的文献检索。",
  search_limit: "搜索服务限流，请稍后重试。",
  search_failed: "搜索服务连接失败，请检查网络、服务权限或额度。可以关闭联网继续对话。",
  search_thread: "请刷新会话，确认会话可用且没有正在生成的任务。",
  search_expired: "该批联网结果已过期或不属于当前会话。请重新查找或移除来源。",
  search_response: "没有收到可用的搜索结果格式，请稍后重试或更换服务。",
  models_empty: "当前密钥未列出可用模型。请检查权限，或手动填写模型。",
  upstream: "模型请求失败，请检查接口、模型和网络。",
  too_large: "请求或输出超过本机服务容量限制。",
  replay: "增量已过期，请恢复完整检查点。",
} as const;
export type ErrorCode = keyof typeof errorText;
export const terminal = ["succeeded", "truncated", "failed", "cancelled", "interrupted"] as const;
export const meterSchema = z.object({
  input: count, output: count, cached: count.optional(), estimated: z.boolean(),
  elapsedMs: z.int().nonnegative().optional(),
});
export type Meter = z.infer<typeof meterSchema>;
const identity = { runId: identifier, attemptId: identifier, seq: z.int().nonnegative() };
const result = {
  code: z.enum(Object.keys(errorText) as ErrorCode[]).optional(), retryAfter: z.number().nonnegative().optional(),
  meter: meterSchema.optional(),
};
export const eventSchema = z.discriminatedUnion("type", [
  z.object({ ...identity, type: z.literal("delta"), text: z.string() }),
  z.object({ ...identity, type: z.literal("heartbeat") }),
  z.object({ ...identity, type: z.literal("end"), status: z.enum(terminal), ...result }),
]);
export const checkpointSchema = z.object({ ...identity, text: z.string(), status: z.enum(["running", ...terminal]), ...result });
export type Frame = z.infer<typeof eventSchema>;
export type Checkpoint = z.infer<typeof checkpointSchema>;

export function consume(state: Checkpoint, event: Frame): Checkpoint {
  if (state.status !== "running" || state.runId !== event.runId || state.attemptId !== event.attemptId || event.seq <= state.seq)
    return state;
  if (event.seq !== state.seq + 1) throw new Error("REPLAY_REQUIRED");
  if (event.type === "end") return { ...state, seq: event.seq, status: event.status,
    code: event.code, retryAfter: event.retryAfter, meter: event.meter };
  return { ...state, seq: event.seq, text: state.text + (event.type === "delta" ? event.text : "") };
}

export function estimate(text: string) {
  const han = (text.match(/[一-鿿]/g) ?? []).length;
  return Math.ceil(han * 1.5 + (text.length - han) * 0.4);
}
export function inputTokens(messages: Command["messages"]) {
  return estimate(messages.map(m => m.content).join("\n"));
}
