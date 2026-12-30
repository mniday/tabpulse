/**
 * TabPulse 标签管家 - 本地持久化存储、单页免清理锁与 7 天多步操作撤销账本 (v1.3)
 */
import { DEFAULT_SETTINGS } from './constants.js';

const STORAGE_KEY = 'tabpulse_state_v1';
let memoryFallbackState = null;

export function mergeSettings(partial = {}) {
  let memoryMode = 'keep-in-memory';
  if (partial?.quarantineMemoryMode === 'discard-to-disk' || partial?.quarantineMemoryMode === 'keep-in-memory') {
    memoryMode = partial.quarantineMemoryMode;
  } else if (partial?.quarantineMemoryMode === undefined && partial?.autoDiscardOnQuarantine === true && partial?._userExplicitMemoryChoice) {
    memoryMode = 'discard-to-disk';
  }

  const rawAi = partial?.aiConfig || {};
  const validEfforts = new Set(['xhigh', 'high', 'medium', 'low', 'none', 'auto']);
  const reasoningEffort = validEfforts.has(rawAi.reasoningEffort) ? rawAi.reasoningEffort : 'high';
  const timeoutSeconds = Math.max(60, Number(rawAi.timeoutSeconds) || 600);
  const mcpOptIn = Boolean(rawAi.mcpBridgeUserOptIn);
  const enableLocalMcpBridge = mcpOptIn ? Boolean(rawAi.enableLocalMcpBridge) : false;

  const undoRetentionDays = Math.max(1, Math.min(365, Number(partial?.undoRetentionDays) || 7));
  const validLangs = new Set(['auto', 'zh-CN', 'en']);
  const uiLanguage = validLangs.has(partial?.uiLanguage) ? partial.uiLanguage : 'auto';

  return {
    ...DEFAULT_SETTINGS,
    ...partial,
    uiLanguage,
    undoRetentionDays,
    quarantineMemoryMode: memoryMode,
    autoDiscardOnQuarantine: memoryMode === 'discard-to-disk',
    domainRules: Array.isArray(partial?.domainRules)
      ? partial.domainRules
      : DEFAULT_SETTINGS.domainRules,
    exemptDomainPatterns: Array.isArray(partial?.exemptDomainPatterns)
      ? partial.exemptDomainPatterns
      : DEFAULT_SETTINGS.exemptDomainPatterns,
    aiConfig: {
      ...DEFAULT_SETTINGS.aiConfig,
      ...rawAi,
      reasoningEffort,
      timeoutSeconds,
      mcpBridgeUserOptIn: mcpOptIn,
      enableLocalMcpBridge,
      fetchedModels: Array.isArray(rawAi.fetchedModels) ? rawAi.fetchedModels : []
    }
  };
}

export function createInitialState() {
  return {
    settings: mergeSettings({}),
    tabTimestamps: {},         // tabId -> { lastAccessedAt, firstSeenAt, url }
    urlTimestampCache: {},     // normalizedUrl -> lastAccessedAt
    protectedUrls: {},         // normalizedUrl -> { url, title, addedAt } (📌 原地单页持久化免清理白名单，跨重启永久免进待清理)
    diskTabSnapshots: {},      // tabId -> { url, title, favIconUrl, cachedAt }
    quarantineGroupMap: {},    // windowId -> groupId
    stashItems: [],            // [{ id, title, url, favIconUrl, domain, tags, savedAt, idleMsWhenSaved }]
    windowSnapshots: [],       // [{ id, name, createdAt, groupCount, tabCount, groups, ungroupedTabs, pinnedTabs }]
    recentAutoJoinLogs: [],    // [{ id, tabId, title, url, groupId, groupTitle, reason, timestamp }]
    aiClustersCache: [],       // [{ id, title, reason, matchExistingGroup, color, tabIds, createdAt }]
    quarantineAiClustersCache: [], // 待清理面板专属 AI 语义细分缓存
    pendingApprovals: [],      // 待人工审批的 AI / MCP 计划队列（内含 sessionMessages 支持继续对话改方案）
    pendingQuestions: [],      // 待用户回答的类 Antigravity 交互提问卡片队列
    aiHistoryLogs: [],         // AI 指令与检索历史
    operationLedger: []        // 7 天多步可独立撤销操作账本（含 AI、MCP 与插件内手动操作）
  };
}

/**
 * 按用户配置的保留天数（默认 7 天）自动清理过期的可撤销操作记录
 */
export function pruneOperationLedger(
  operationLedger = [],
  retentionDays = 7,
  maxEntries = 300,
  now = Date.now()
) {
  if (!Array.isArray(operationLedger) || operationLedger.length === 0) return [];
  const days = Math.max(1, Number(retentionDays) || 7);
  const cutoff = now - days * 86_400_000;
  return operationLedger
    .filter((entry) => entry && typeof entry.timestamp === 'number' && entry.timestamp >= cutoff)
    .slice(0, maxEntries);
}

function resolveStorageArea(customArea) {
  if (customArea) return customArea;
  if (typeof chrome !== 'undefined' && chrome?.storage?.local) {
    return chrome.storage.local;
  }
  return null;
}

export async function loadAppState(customArea = null) {
  const area = resolveStorageArea(customArea);
  if (!area) {
    if (!memoryFallbackState) memoryFallbackState = createInitialState();
    return structuredClone(memoryFallbackState);
  }

  const raw = await area.get(STORAGE_KEY);
  const saved = raw?.[STORAGE_KEY] || {};
  const mergedSettings = mergeSettings(saved.settings);

  // 兼容旧版单条 lastAiUndoSnapshot 平滑升级入 operationLedger
  let ledger = Array.isArray(saved.operationLedger) ? saved.operationLedger : [];
  if (ledger.length === 0 && saved.lastAiUndoSnapshot) {
    ledger = [
      {
        opId: `op_migrated_${saved.lastAiUndoSnapshot.createdAt || Date.now()}`,
        timestamp: saved.lastAiUndoSnapshot.createdAt || Date.now(),
        category: 'ai',
        actionTitle: saved.lastAiUndoSnapshot.summary || 'AI 标签操作',
        undone: false,
        snapshot: saved.lastAiUndoSnapshot
      }
    ];
  }

  return {
    ...createInitialState(),
    ...saved,
    settings: mergedSettings,
    tabTimestamps: saved.tabTimestamps || {},
    urlTimestampCache: saved.urlTimestampCache || {},
    protectedUrls: saved.protectedUrls && typeof saved.protectedUrls === 'object' ? saved.protectedUrls : {},
    diskTabSnapshots: saved.diskTabSnapshots || {},
    quarantineGroupMap: saved.quarantineGroupMap || {},
    stashItems: Array.isArray(saved.stashItems) ? saved.stashItems : [],
    windowSnapshots: Array.isArray(saved.windowSnapshots) ? saved.windowSnapshots : [],
    recentAutoJoinLogs: Array.isArray(saved.recentAutoJoinLogs) ? saved.recentAutoJoinLogs : [],
    aiClustersCache: Array.isArray(saved.aiClustersCache) ? saved.aiClustersCache : [],
    quarantineAiClustersCache: Array.isArray(saved.quarantineAiClustersCache) ? saved.quarantineAiClustersCache : [],
    pendingApprovals: Array.isArray(saved.pendingApprovals) ? saved.pendingApprovals : [],
    pendingQuestions: Array.isArray(saved.pendingQuestions) ? saved.pendingQuestions : [],
    aiHistoryLogs: Array.isArray(saved.aiHistoryLogs) ? saved.aiHistoryLogs : [],
    operationLedger: pruneOperationLedger(ledger, mergedSettings.undoRetentionDays)
  };
}

export async function saveAppState(nextState, customArea = null) {
  const mergedSettings = mergeSettings(nextState?.settings);
  const normalized = {
    ...createInitialState(),
    ...nextState,
    settings: mergedSettings,
    operationLedger: pruneOperationLedger(
      nextState?.operationLedger || [],
      mergedSettings.undoRetentionDays
    )
  };
  delete normalized.lastAiUndoSnapshot;

  const area = resolveStorageArea(customArea);
  if (!area) {
    memoryFallbackState = structuredClone(normalized);
    return normalized;
  }
  await area.set({ [STORAGE_KEY]: normalized });
  return normalized;
}

export function pruneUrlCache(
  urlTimestampCache = {},
  maxEntries = 2500,
  maxAgeDays = 30,
  now = Date.now(),
  forceAgeSweep = false
) {
  const keys = Object.keys(urlTimestampCache);
  if (!forceAgeSweep && keys.length <= maxEntries) {
    return urlTimestampCache;
  }
  const cutoff = now - maxAgeDays * 24 * 3600 * 1000;
  const entries = Object.entries(urlTimestampCache)
    .filter(([, ts]) => typeof ts === 'number' && ts >= cutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxEntries);
  return Object.fromEntries(entries);
}

export function exportBackupPayload(state) {
  return JSON.stringify(
    {
      app: 'TabPulse',
      version: '2.0.0',
      exportedAt: new Date().toISOString(),
      settings: {
        ...state.settings,
        aiConfig: {
          ...state.settings.aiConfig,
          apiKey: ''
        }
      },
      protectedUrls: state.protectedUrls || {},
      stashItems: state.stashItems || [],
      windowSnapshots: state.windowSnapshots || []
    },
    null,
    2
  );
}

export function importBackupPayload(jsonText, currentState) {
  const parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('备份文件格式无效');
  }

  const incomingSettings = parsed.settings || {};
  const mergedSettings = mergeSettings({
    ...currentState.settings,
    ...incomingSettings,
    aiConfig: {
      ...currentState.settings.aiConfig,
      ...(incomingSettings.aiConfig || {}),
      apiKey: incomingSettings?.aiConfig?.apiKey || currentState.settings.aiConfig.apiKey
    }
  });

  const mergedProtectedUrls = {
    ...(currentState.protectedUrls || {}),
    ...(parsed.protectedUrls && typeof parsed.protectedUrls === 'object' ? parsed.protectedUrls : {})
  };

  const existingStashById = new Map((currentState.stashItems || []).map((item) => [item.id, item]));
  for (const item of Array.isArray(parsed.stashItems) ? parsed.stashItems : []) {
    if (item && item.url) {
      const id = item.id || `stash_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      existingStashById.set(id, { ...item, id });
    }
  }

  const mergedStash = [...existingStashById.values()].sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));

  const existingSnapById = new Map((currentState.windowSnapshots || []).map((s) => [s.id, s]));
  for (const snap of Array.isArray(parsed.windowSnapshots) ? parsed.windowSnapshots : []) {
    if (snap && (Array.isArray(snap.groups) || Array.isArray(snap.ungroupedTabs))) {
      const sid = snap.id || `win_snap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      existingSnapById.set(sid, { ...snap, id: sid });
    }
  }
  const mergedSnapshots = [...existingSnapById.values()]
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 40);

  return {
    ...currentState,
    settings: mergedSettings,
    protectedUrls: mergedProtectedUrls,
    stashItems: mergedStash,
    windowSnapshots: mergedSnapshots
  };
}
