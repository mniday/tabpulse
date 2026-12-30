/**
 * TabPulse 标签管家 - OpenAI 兼容大模型客户端 (v1.2)
 * 支持：
 * 1) /models 自动拉取可用模型列表（兼容 OpenAI / New-api / DeepSeek / 火山方舟 / Ollama）
 * 2) 自定义思考强度 reasoning_effort（默认为 'high' 高思考强度），默认 600 秒长超时防截断
 * 3) 标准 Tool Calling 工具调用对话接口 + 语义聚类接口
 */
import { extractDomainProfile, detectSearchPage, isInternalBrowserUrl } from './url-utils.js';

export function resolveChatCompletionsUrl(baseUrl) {
  const cleaned = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleaned) {
    throw new Error('请先在设置页填写 AI API Base URL');
  }
  if (cleaned.endsWith('/chat/completions')) {
    return cleaned;
  }
  return `${cleaned}/chat/completions`;
}

export function resolveModelsUrl(baseUrl) {
  let cleaned = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleaned) {
    throw new Error('请先填写 AI API Base URL');
  }
  if (cleaned.endsWith('/chat/completions')) {
    cleaned = cleaned.slice(0, -'/chat/completions'.length);
  }
  if (cleaned.endsWith('/models')) {
    return cleaned;
  }
  return `${cleaned}/models`;
}

export function buildAuthHeaders(apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  const trimmedKey = String(apiKey || '').trim();
  if (trimmedKey) {
    headers.Authorization = `Bearer ${trimmedKey}`;
  }
  return headers;
}

export function applyReasoningEffortFields(requestBody, reasoningEffort = 'high') {
  const effort = String(reasoningEffort || 'high').trim().toLowerCase();
  if (effort && effort !== 'auto') {
    requestBody.reasoning_effort = effort;
  }
  return requestBody;
}

function createTimeoutSignal(timeoutSeconds = 600) {
  const ms = Math.max(60, Number(timeoutSeconds) || 600) * 1000;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

/**
 * 自动从 {baseUrl}/models 获取可用模型 ID 列表
 */
export async function fetchAvailableModels({ aiConfig = {}, fetchImpl = fetch }) {
  const modelsUrl = resolveModelsUrl(aiConfig.baseUrl);
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(modelsUrl);
  if (!isLocal && !String(aiConfig.apiKey || '').trim()) {
    throw new Error('请先填写 API Key 再获取模型列表');
  }

  const resp = await fetchImpl(modelsUrl, {
    method: 'GET',
    headers: buildAuthHeaders(aiConfig.apiKey),
    signal: createTimeoutSignal(30)
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`获取模型列表失败 (HTTP ${resp.status}): ${errText.slice(0, 140)}`);
  }

  const payload = await resp.json();
  let rawList = [];
  if (Array.isArray(payload?.data)) {
    rawList = payload.data.map((item) => item?.id || item?.name);
  } else if (Array.isArray(payload?.models)) {
    rawList = payload.models.map((item) => item?.id || item?.name || item?.model);
  } else if (Array.isArray(payload)) {
    rawList = payload.map((item) => (typeof item === 'string' ? item : item?.id || item?.name));
  }

  const models = [...new Set(rawList.map((m) => String(m || '').trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b)
  );

  if (models.length === 0) {
    throw new Error('接口返回成功但未解析到模型 ID，可直接手动输入模型名称');
  }

  return models;
}

/**
 * 通用大模型对话补全请求（支持 Tool Calling 与自定义思考强度 reasoning_effort）
 * 注意：严格遵守“绝不为防超时降低思考强度”原则；仅当目标为不支持 reasoning_effort 字段的旧版纯非推理接口明确报 HTTP 400 参数未知错误时才做字段兼容重试
 */
export async function callChatCompletion({
  aiConfig = {},
  messages = [],
  tools = undefined,
  toolChoice = undefined,
  temperature = undefined,
  maxTokens = undefined,
  fetchImpl = fetch
}) {
  const endpoint = resolveChatCompletionsUrl(aiConfig.baseUrl);
  const model = String(aiConfig.model || '').trim();
  if (!model) {
    throw new Error('请先在设置页选择或手动输入模型 ID (Model)');
  }
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(endpoint);
  if (!isLocal && !String(aiConfig.apiKey || '').trim()) {
    throw new Error('请先在设置页填写 API Key');
  }

  const effort = aiConfig.reasoningEffort || 'high';
  const body = {
    model,
    messages
  };
  applyReasoningEffortFields(body, effort);

  // 部分高思考模型 (如 OpenAI o1/o3) 不接受非 1 的 temperature，仅在显式指定且关闭思考时附带 temperature
  if (typeof temperature === 'number' && (effort === 'none' || effort === 'auto')) {
    body.temperature = temperature;
  }
  if (typeof maxTokens === 'number') {
    body.max_tokens = maxTokens;
  }
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    if (toolChoice) body.tool_choice = toolChoice;
  }

  const headers = buildAuthHeaders(aiConfig.apiKey);
  const signal = createTimeoutSignal(aiConfig.timeoutSeconds || 600);

  let resp = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal
  });

  // 仅当接口因不认识 reasoning_effort 字段立即报 400 参数校验错误时，剥离未知字段兼容旧模型
  if (!resp.ok && resp.status === 400 && body.reasoning_effort) {
    const errText = await resp.text().catch(() => '');
    if (/reasoning_effort|unknown.*(field|param)|unrecognized|extra_forbidden|unsupported/i.test(errText)) {
      const compatBody = { ...body };
      delete compatBody.reasoning_effort;
      if (typeof temperature === 'number') compatBody.temperature = temperature;
      resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(compatBody),
        signal
      });
    } else {
      throw new Error(`AI 接口请求失败 (HTTP 400): ${errText.slice(0, 180)}`);
    }
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`AI 接口请求失败 (HTTP ${resp.status}): ${errText.slice(0, 180)}`);
  }

  return resp.json();
}

function extractJsonObject(rawContent) {
  if (!rawContent || typeof rawContent !== 'string') {
    throw new Error('AI 返回内容为空');
  }
  const fenced = rawContent.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : rawContent.trim();
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error('无法解析 AI 返回的 JSON 结构');
  }
  return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
}

export async function runAiSemanticClustering({
  tabs = [],
  aiConfig = {},
  existingGroupTitles = [],
  fetchImpl = fetch
}) {
  const candidateTabs = tabs
    .filter((t) => t && !isInternalBrowserUrl(t.url))
    .slice(0, 60);

  if (candidateTabs.length < 2) {
    return [];
  }

  const tabById = new Map(candidateTabs.map((t) => [t.id, t]));
  const compactItems = candidateTabs.map((t) => {
    const dom = extractDomainProfile(t.url);
    const search = detectSearchPage(t.url);
    return {
      id: t.id,
      title: String(t.title || '').slice(0, 90),
      host: dom.hostWithPort,
      query: search.query || undefined
    };
  });

  const systemPrompt = [
    '你是一个精准的浏览器标签页语义归类助手。',
    '请将用户未分组的散落标签页按“同一研究主题 / 同一任务意图”聚合成若干主题簇（只输出包含至少 2 个标签的簇，无法归类的零散页直接忽略）。',
    existingGroupTitles.length > 0
      ? `用户现有的标签组名称包括：[${existingGroupTitles.join(', ')}]。如果某个簇明显属于其中某个现有组，请将 matchExistingGroup 设为该现有组名，否则设为 null。`
      : 'matchExistingGroup 设为 null。',
    '严格只输出合法 JSON 对象，格式如下：',
    '{"clusters":[{"title":"2到6字简短中文组名","reason":"一句话归类依据","matchExistingGroup":null,"color":"blue|green|yellow|orange|pink|purple|cyan|red|grey","tabIds":[1,2]}]}'
  ].join('\n');

  const data = await callChatCompletion({
    aiConfig,
    temperature: 0.2,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: JSON.stringify(compactItems) }
    ],
    fetchImpl
  });

  const content = data?.choices?.[0]?.message?.content || '';
  const parsed = extractJsonObject(content);
  const rawClusters = Array.isArray(parsed?.clusters) ? parsed.clusters : [];

  const usedIds = new Set();
  const validColors = new Set(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);
  const results = [];

  for (const c of rawClusters) {
    const cleanIds = (Array.isArray(c?.tabIds) ? c.tabIds : [])
      .map((id) => Number(id))
      .filter((id) => tabById.has(id) && !usedIds.has(id));

    if (cleanIds.length < 2) continue;
    for (const id of cleanIds) usedIds.add(id);

    const memberTabs = cleanIds.map((id) => tabById.get(id));
    const hosts = [
      ...new Set(memberTabs.map((t) => extractDomainProfile(t.url).hostWithPort.replace(/^www\./, '')).filter(Boolean))
    ];

    results.push({
      id: `ai_cluster_${Date.now()}_${cleanIds.join('_')}`,
      source: 'ai',
      suggestedTitle: String(c.title || 'AI 主题组').trim().slice(0, 14),
      categoryBadge: c.matchExistingGroup ? `建议并入 [${c.matchExistingGroup}]` : '✨ AI 跨站语义',
      reason: String(c.reason || '').trim(),
      matchExistingGroup: c.matchExistingGroup || null,
      color: validColors.has(c.color) ? c.color : 'purple',
      hostsSummary: hosts.slice(0, 3).join(' / '),
      tabIds: cleanIds,
      tabs: memberTabs
    });
  }

  return results;
}

export async function testAiConnection({ aiConfig = {}, fetchImpl = fetch }) {
  const start = Date.now();
  const data = await callChatCompletion({
    aiConfig,
    messages: [{ role: 'user', content: '请仅回复 OK' }],
    fetchImpl
  });
  const reply = data?.choices?.[0]?.message?.content?.trim() || 'OK';
  return {
    ok: true,
    latencyMs: Date.now() - start,
    modelUsed: data?.model || aiConfig.model,
    effortUsed: aiConfig.reasoningEffort || 'high',
    reply
  };
}
