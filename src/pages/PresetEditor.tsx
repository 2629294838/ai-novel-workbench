import { useState } from "react";
import { discoverModels, saveConfig, testConfig } from "../features/ai/aiStore";
import { settingsSchema, type Profile, type ProfileId, type Settings } from "../shared/gateway";
import { excludedFields, extraFields, parameterError, requestHeaders } from "../shared/relay";
import styles from "./AISettingsPage.module.css";

type FormData = Settings & { extraHeaders?: string; apiKey: string };
const defaultForm: FormData = {
  idleTimeoutMs: 300000, storage: "system", name: "",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "",
  temperature: 1,
  maxTokens: 32000,
  contextWindow: 128000,
  supportsStreaming: true,
  reasoningEffort: "",
  extraBody: "",
  excludeBody: "",
  tokenLimitParam: "max_tokens",
  omitTemperature: false,
  timeoutMs: 15 * 60 * 1000,
};


const TEMPLATES: { label: string; values: Partial<FormData> }[] = [
  {
    label: "Claude Opus 5.5（OpenRouter）",
    values: {
      name: "Claude Opus 5.5",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "anthropic/claude-opus-5.5",
      temperature: 1,
      maxTokens: 32000,
      contextWindow: 1000000,
      reasoningEffort: "",
      extraBody: "",
      tokenLimitParam: "max_tokens",
      omitTemperature: false,
      timeoutMs: 15 * 60 * 1000,
    },
  },
  {
    label: "GLM-5.3（智谱 BigModel）",
    values: {
      name: "GLM-5.3",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      model: "glm-5.3",
      temperature: 1,
      maxTokens: 32000,
      contextWindow: 1000000,
      reasoningEffort: "low",
      extraBody: "",
      tokenLimitParam: "max_tokens",
      omitTemperature: false,
      timeoutMs: 15 * 60 * 1000,
    },
  },
  {
    label: "Kimi K3（Moonshot）",
    values: {
      name: "Kimi K3",
      baseUrl: "https://api.moonshot.cn/v1",
      model: "kimi-k3",
      temperature: 1,
      maxTokens: 32000,
      contextWindow: 1048576,
      reasoningEffort: "low",
      extraBody: "",
      tokenLimitParam: "max_tokens",
      omitTemperature: false,
      timeoutMs: 15 * 60 * 1000,
    },
  },
  {
    label: "DeepSeek V4 Pro（官方）",
    values: {
      name: "DeepSeek V4 Pro",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-v4-pro",
      temperature: 1,
      maxTokens: 32000,
      contextWindow: 1000000,
      reasoningEffort: "",
      extraBody: "",
      tokenLimitParam: "max_tokens",
      omitTemperature: false,
      timeoutMs: 15 * 60 * 1000,
    },
  },
  {
    label: "Gemini 4 Argon（Google）",
    values: {
      name: "Gemini 4 Argon",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-4-argon",
      temperature: 1,
      maxTokens: 32000,
      contextWindow: 1000000,
      reasoningEffort: "",
      extraBody: "",
      tokenLimitParam: "max_tokens",
      omitTemperature: false,
      timeoutMs: 15 * 60 * 1000,
    },
  },
  {
    label: "Qwen3.8-Max（DashScope）",
    values: {
      name: "Qwen3.8-Max",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen3.8-max",
      temperature: 0.9,
      maxTokens: 32000,
      contextWindow: 1000000,
      reasoningEffort: "",
      extraBody: '{"enable_thinking": false}',
      tokenLimitParam: "max_tokens",
      omitTemperature: false,
      timeoutMs: 15 * 60 * 1000,
    },
  },
  {
    label: "GPT-6 Astra（OpenAI）",
    values: {
      name: "GPT-6 Astra",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-6-astra",
      temperature: 1,
      maxTokens: 32000,
      contextWindow: 1050000,
      reasoningEffort: "medium",
      extraBody: "",
      tokenLimitParam: "max_completion_tokens",
      omitTemperature: true,
      timeoutMs: 15 * 60 * 1000,
    },
  },
];

export function PresetEditor({ id, current, busy, setBusy, onChanged, dirty }: {
  id: ProfileId; current?: Profile; busy: boolean; setBusy: (value: boolean) => void;
  onChanged: (saved: Profile) => Promise<void>; dirty: () => void;
}) {
  const [form, setForm] = useState<FormData>(() => current
    ? { ...settingsSchema.strip().parse(current), apiKey: "" } : defaultForm);
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<"success" | "error" | null>(null);
  const [testMessage, setTestMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [presetLabel, setPresetLabel] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState(!!form.model);
  const [connecting, setConnecting] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [advanced, setAdvanced] = useState(false);

  const reusable = current?.baseUrl === form.baseUrl.trim() &&
    (form.storage === "session" || current?.storage === "system");

  const savedHeaders = reusable && current?.hasExtraHeaders;
  const bodyError = parameterError(extraFields, form.extraBody);
  const excludeError = parameterError(excludedFields, form.excludeBody);
  const headerError = parameterError(requestHeaders, form.extraHeaders ?? "");
  const filtered = models.filter(model => model.toLowerCase().includes(filter.trim().toLowerCase()));
  const connection = {
    baseUrl: form.baseUrl.trim(), apiKey: form.apiKey, storage: form.storage, projectId: form.projectId,
    extraHeaders: form.extraHeaders, expectedVersion: current?.version ?? 0,
  };
  const resetCatalog = (showManual: boolean) => {
    setModels([]);
    setFilter("");
    setManual(showManual);
    setCatalogError("");
  };
  const connect = async () => {
    setShowKey(false);
    setTestResult(null);
    if (headerError) { setAdvanced(true); return; }
    if (!form.apiKey.trim() && !reusable) { setCatalogError("请先填写这个地址的 API Key。"); return; }
    if (!settingsSchema.shape.baseUrl.safeParse(connection.baseUrl).success) {
      setCatalogError("请填写完整的 HTTPS 接口地址，本机服务也可以使用 HTTP。");
      return;
    }
    setBusy(true);
    setConnecting(true);
    setCatalogError("");
    try {
      const catalog = await discoverModels(id, connection);
      if (catalog.baseUrl !== form.baseUrl) dirty();
      setForm(prev => ({ ...prev, baseUrl: catalog.baseUrl }));
      setModels(catalog.models);
      setFilter("");
      setManual(false);
    } catch (error) {
      resetCatalog(true);
      setCatalogError(error instanceof Error ? error.message : "无法读取模型列表，请手动填写。");
    } finally { setBusy(false); setConnecting(false); }
  };

  const update = <K extends keyof FormData>(field: K, value: FormData[K]) => {
    dirty();
    if (["baseUrl", "apiKey", "extraHeaders", "storage"].includes(field))
      resetCatalog(field !== "baseUrl" && !!form.model);
    setForm((prev) => ({ ...prev, ...(field === "baseUrl" ? { apiKey: "", extraHeaders: undefined, model: "" } : {}),
      [field]: value }));
    if (field !== "name" && field !== "apiKey" && field !== "storage") setPresetLabel("");
    setTestResult(null);
  };

  const applyPreset = (label: string) => {
    setPresetLabel(label);
    setTestResult(null);
    const preset = TEMPLATES.find((item) => item.label === label);
    if (!preset) return;
    dirty();
    resetCatalog(true);
    setForm((prev) => ({ ...prev, ...preset.values, name: prev.name || preset.values.name || "",
      ...(prev.baseUrl !== preset.values.baseUrl ? { apiKey: "", extraHeaders: undefined } : {}) }));
  };

  const submit = async (mode: "test" | "save") => {
    setBusy(true);
    setShowKey(false);
    setTesting(mode === "test");
    setSaving(mode === "save");
    setTestResult(null);
    try {
      if (!form.apiKey.trim() && !reusable) throw new Error("请为这个地址填写 API Key。");
      if (!form.model.trim()) throw new Error("请先获取并选择模型，或手动填写模型名称。");
      if (!manual && models.length && !models.includes(form.model))
        throw new Error("请从列表选择模型，或切换到手动填写确认名称。");
      if (bodyError || excludeError || headerError) {
        setAdvanced(true);
        throw new Error("请检查附加参数中标出的错误。");
      }
      const data = { ...form, ...connection, name: form.name.trim() || form.model.slice(0, 120) };
      if (mode === "test") {
        const result = await testConfig(id, data);
        setTestResult("success");
        setTestMessage(`连接成功，耗时 ${result.elapsedMs} 毫秒。`);
      } else {
        const saved = await saveConfig(data, id);
        setForm(prev => ({ ...prev, apiKey: "", extraHeaders: undefined }));
        await onChanged(saved);
      }
    } catch (error) {
      setTestResult("error");
      setTestMessage(error instanceof Error ? error.message : "连接操作失败。");
    } finally { setBusy(false); setTesting(false); setSaving(false); }
  };

  return (
      <fieldset disabled={busy} className={styles.form}>
        <div className={styles.field}>
          <label htmlFor="profileName">预设名称</label>
          <input id="profileName" type="text" value={form.name} maxLength={120} placeholder="例如，长篇正文 · 留空使用模型名"
            onChange={e => update("name", e.target.value)} />
        </div>
        <div className={styles.row}>
        <div className={styles.field}>
          <label htmlFor="storage">凭据保存方式</label>
          <select id="storage" value={form.storage} onChange={e => update("storage", e.target.value as Settings["storage"])}>
            <option value="system">系统凭据库 · 重启后可用</option>
            <option value="session">仅本次服务使用 · 重启后清除</option>
          </select>
          <span className={styles.hint}>{form.storage === "system" ? "密钥与附加请求头保存在系统凭据库。" :
            current?.storage === "system" || current?.restoresSystem ? "重启后恢复此预设的系统版本。" : "此预设和引用它的方案将在服务重启后清除。"}</span>
        </div>
        <div className={styles.field}>
          <label htmlFor="preset">接口模板</label>
          <select id="preset"
            value={presetLabel}
            onChange={(e) => applyPreset(e.target.value)}
          >
            <option value="">自定义 / 手动填写</option>
            {TEMPLATES.map((preset) => (
              <option key={preset.label} value={preset.label}>
                {preset.label}
              </option>
            ))}
          </select>
          <span className={styles.hint}>
            切换地址会清空输入的密钥和附加请求头。
          </span>
        </div>

        </div>

        <div className={styles.field}>
          <label htmlFor="base-url">Base URL</label>
          <input
            id="base-url" type="text" value={form.baseUrl}
            onChange={(e) => update("baseUrl", e.target.value)}
            placeholder="https://api.openai.com/v1"
          />
          <span className={styles.hint}>
            填写中转站提供的 API 根地址，保留 /v1 等前缀。工作台会自动追加 /models 或 /chat/completions。
          </span>
        </div>

        <div className={styles.field}>
          <label htmlFor="api-key">API Key</label>
          <div className={styles.keyField}>
            <input
              id="api-key" type={showKey ? "text" : "password"}
              value={form.apiKey}
              onChange={(e) => update("apiKey", e.target.value)}
              autoComplete="off" aria-label="API Key" placeholder={reusable ? "留空沿用已保存的凭据" : "输入 API Key"}
            />
            <button
              className={styles.toggleBtn}
              onClick={() => setShowKey(!showKey)}
              type="button"
            >
              {showKey ? "隐藏" : "显示"}
            </button>
          </div>
          {reusable && <span className={styles.hint}>已有凭据 · 修改地址需重新填写</span>}
        </div>

        <div className={styles.discovery}>
          <div className={styles.connect}>
            <button type="button" className={styles.saveBtn} onClick={connect}>
              {connecting ? "正在读取模型…" : models.length ? "刷新模型列表" : "连接并获取模型"}
            </button>
            <span className={styles.hint} role="status">
              {models.length ? `已读取 ${models.length} 个模型。聊天能力可通过下方测试确认。` : "仅读取模型列表，不发送聊天消息。"}
            </span>
          </div>
          {catalogError && <div className={styles.problem} role="alert">{catalogError}</div>}
          <div className={styles.modelLabel}>
            <strong>模型</strong>
            {(!manual || models.length > 0) && <button type="button" onClick={() => {
              setManual(!manual); setFilter("");
            }}>{manual ? "从列表选择" : "手动填写"}</button>}
          </div>
          {manual ? <div className={styles.field}>
            <input type="text" aria-label="模型" value={form.model} onChange={e => update("model", e.target.value)}
              placeholder="填写中转站提供的完整模型 ID" />
          </div> : models.length ? <div className={styles.field}>
            {models.length > 8 && <input aria-label="搜索模型" type="text" placeholder="输入关键词筛选模型"
              value={filter} onChange={e => setFilter(e.target.value)} />}
            <select aria-label="可用模型" value={form.model} onChange={e => { update("model", e.target.value); setFilter(""); }}>
              <option value="" disabled>{filtered.length ? "请选择模型" : "没有匹配项"}</option>
              {!!form.model && !filtered.includes(form.model) && <option disabled value={form.model}>
                {form.model}（{models.includes(form.model) ? "当前选择" : "原配置，未在列表中"}）
              </option>}
              {filtered.map(model => <option value={model} key={model}>{model}</option>)}
            </select>
            {filter && <span className={styles.hint}>匹配 {filtered.length} 个模型</span>}
            {form.model && !models.includes(form.model) && <span className={styles.problem}>
              目录里没有原模型。可重新选择，或切换到手动填写确认名称。
            </span>}
          </div> : <span className={styles.hint}>连接后在这里选择模型。中转站未开放列表时可手动填写。</span>}
        </div>

        <details className={styles.extras} open={advanced} onToggle={e => setAdvanced(e.currentTarget.open)}>
          <summary>附加参数 <span>{bodyError || excludeError || headerError ? "格式待修正" :
            form.extraBody.trim() || form.excludeBody.trim() || (form.extraHeaders ?? savedHeaders) ? "已设置" : "可选"}</span></summary>
          <div className={styles.extraFields}>
            <p>主体参数仅用于聊天请求。请求头同时应用于模型列表、连接测试和生成。</p>
            <div className={styles.field}>
              <label htmlFor="extraBody">包括主体参数 · YAML 对象</label>
              <textarea id="extraBody" value={form.extraBody} onChange={e => update("extraBody", e.target.value)}
                rows={4} spellCheck={false} aria-invalid={!!bodyError}
                placeholder={"top_k: 20\nrepetition_penalty: 1.1"} />
              {bodyError && <span className={styles.problem}>{bodyError}</span>}
              <span className={styles.hint}>兼容原有 JSON。请勿在主体参数中填写密钥。模型、消息、流式开关和输出上限由工作台管理。</span>
            </div>
            <div className={styles.field}>
              <label htmlFor="excludeBody">排除主体参数 · YAML 数组</label>
              <textarea id="excludeBody" value={form.excludeBody} onChange={e => update("excludeBody", e.target.value)}
                rows={3} spellCheck={false} aria-invalid={!!excludeError}
                placeholder={"- frequency_penalty\n- presence_penalty"} />
              {excludeError && <span className={styles.problem}>{excludeError}</span>}
              <span className={styles.hint}>合并后移除指定的顶层字段。可排除 temperature 或 reasoning_effort。</span>
            </div>
            <div className={styles.field}>
              <label htmlFor="extraHeaders">包含请求标头 · YAML 对象</label>
              <textarea id="extraHeaders" value={form.extraHeaders ?? ""} onChange={e => update("extraHeaders", e.target.value || undefined)}
                autoComplete="off" rows={3} spellCheck={false} aria-invalid={!!headerError}
                placeholder={savedHeaders ? "已保存请求头，留空沿用。重新填写将整组替换。" : "User-Agent: NovelWorkbench/1.0\nX-Client-Name: MyWorkspace"} />
              {headerError && <span className={styles.problem}>{headerError}</span>}
              <span className={styles.hint}>标头随密钥保管，保存后不回显。认证、主机和传输控制字段由网关管理。</span>
              {savedHeaders && <label className={styles.checkboxLabel}>
                <input type="checkbox" checked={form.extraHeaders === ""}
                  onChange={e => update("extraHeaders", e.target.checked ? "" : undefined)} />移除已保存的附加请求头
              </label>}
            </div>
          </div>
        </details>

        <details className={styles.extras}>
          <summary>生成设置 <span>{form.supportsStreaming ? "流式" : "普通"} · {form.maxTokens} tokens</span></summary>
          <div className={styles.extraFields}>
            <div className={styles.field}>
              <label htmlFor="temperature">Temperature ({form.temperature})</label>
              <input
                id="temperature" type="range"
                min="0"
                max="2"
                step="0.1"
                value={form.temperature}
                onChange={(e) => update("temperature", parseFloat(e.target.value))}
              />
              <span className={styles.hint}>
                创意写作建议 0.9–1.0。Claude 5.x 只接受默认值 1.0；如果模型拒绝 temperature，请勾选下方“省略 temperature”。
              </span>
            </div>

            <div className={styles.row}>
              <div className={styles.field}>
                <label htmlFor="maxTokens">Max Tokens</label>
                <input
                  id="maxTokens"
                  type="number"
                  value={form.maxTokens}
                  onChange={(e) => update("maxTokens", Number(e.target.value))}
                />
                <span className={styles.hint}>建议 32000；推理模型的思考 token 也计入这里。</span>
              </div>
              <div className={styles.field}>
                <label htmlFor="contextWindow">Context Window</label>
                <input
                  id="contextWindow"
                  type="number"
                  value={form.contextWindow}
                  onChange={(e) =>
                    update("contextWindow", Number(e.target.value))
                  }
                />
                <span className={styles.hint}>必须与模型实际窗口一致；用于上下文预算。</span>
              </div>
            </div>

            <div className={styles.row}>
              <div className={styles.field}>
                <label htmlFor="timeoutMs">单次请求超时（毫秒）</label>
                <input
                  id="timeoutMs"
                  type="number"
                  min={10000}
                  step={30000}
                  value={form.timeoutMs}
                  onChange={(e) => update("timeoutMs", Number(e.target.value))}
                />
                <span className={styles.hint}>
                  正文生成建议 600000–1800000；连接测试固定 60 秒。
                </span>
              </div>
              <div className={styles.field}>
                <label htmlFor="tokenLimitParam">输出上限字段</label>
                <select
                  id="tokenLimitParam"
                  value={form.tokenLimitParam}
                  onChange={(e) =>
                    update(
                      "tokenLimitParam",
                      e.target.value as FormData["tokenLimitParam"]
                    )
                  }
                >
                  <option value="max_tokens">max_tokens（大多数兼容接口）</option>
                  <option value="max_completion_tokens">
                    max_completion_tokens（OpenAI 新模型）
                  </option>
                </select>
                <span className={styles.hint}>
                  OpenAI 新推理模型可能要求 max_completion_tokens。
                </span>
              </div>
            </div>

            <div className={styles.field}>
              <label htmlFor="reasoningEffort">reasoning_effort（可选）</label>
              <input
                type="text"
                id="reasoningEffort" value={form.reasoningEffort}
                onChange={(e) => update("reasoningEffort", e.target.value)}
                placeholder="low / medium / high / max / xhigh"
              />
              <span className={styles.hint}>
                可选值因厂商而异，留空则不发送。Kimi K3、GLM-5.3 默认最高强度思考，正文建议 low 或 high。
              </span>
            </div>

            <div className={styles.field}>
              <label className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={form.omitTemperature}
                  onChange={(e) => update("omitTemperature", e.target.checked)}
                />
                省略 temperature（Claude 5.x / 部分推理模型）
              </label>
            </div>

            <div className={styles.field}>
              <label className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={form.supportsStreaming}
                  onChange={(e) => update("supportsStreaming", e.target.checked)}
                />
                支持流式输出
              </label>
            </div>

            <div className={styles.field}>
              <label htmlFor="idle">流式空闲超时（毫秒）</label>
              <input id="idle" type="number" value={form.idleTimeoutMs} onChange={e => update("idleTimeoutMs", Number(e.target.value))} />
            </div>
          </div>
        </details>
        <div className={styles.actions}>
          <button
            className={styles.saveBtn}
            onClick={() => submit("save")}
            disabled={saving}
          >
            {saving ? "保存中..." : "保存预设"}
          </button>
          <button
            className={styles.testBtn}
            onClick={() => submit("test")}
            disabled={testing || !form.model.trim()}
          >
            {testing ? "测试中..." : "测试连接"}
          </button>
          {testResult && (
          <div role={testResult === "error" ? "alert" : "status"}
            className={`${styles.testResult} ${
              testResult === "success" ? styles.success : styles.error
            }`}
          >
            {testMessage}
          </div>
          )}
        </div>
      </fieldset>
  );
}
