/**
 * TabPulse 标签管家 - Manifest V3 高性能后台服务工作线程 (v1.3)
 * 新增能力：
 * 1) 📌 原地单页持久化免清理锁 (protectedUrls)：不建组、自动移出待清理组、跨重启永久免进待清理
 * 2) 7 天全局多步可独立撤销账本 (operationLedger)：覆盖每一次 AI / MCP 审批操作与插件内手动关闭/暂存/建组/去重，任意单条均可独立撤销
 * 3) 类 Antigravity 结构化提问续接 (ANSWER_AI_QUESTION) 与待审批方案原地对话修改 (REVISE_AI_PLAN)
 */
import {
  loadAppState,
  saveAppState,
  mergeSettings,
  pruneUrlCache,
  pruneOperationLedger,
  exportBackupPayload,
  importBackupPayload
} from '../shared/storage.js';
import {
  bootstrapTabs,
  recordTabActivation,
  recordTabUrlChange,
  unlockAndRefreshTab,
  computeIdleMeta
} from '../shared/tracker.js';
import {
  findExistingGroupMatches,
  clusterUngroupedTabs,
  categorizeQuarantineTabs,
  extractSuggestedDomainRules
} from '../shared/clustering.js';
import { scanNoiseTabs } from '../shared/dedupe.js';
import {
  runAiSemanticClustering,
  testAiConnection,
  fetchAvailableModels
} from '../shared/ai-client.js';
import {
  isReadOnlyTool,
  executeReadOnlyToolLocally,
  compileApprovalPlanFromToolCalls
} from '../shared/mcp-tools.js';
import {
  planTabActionsWithAi,
  continueAiAfterQuestion,
  revisePendingApprovalPlan
} from '../shared/ai-agent.js';
import { stripMarkdownToPlain } from '../shared/markdown.js';
import { resolveUiLanguage } from '../shared/i18n.js';
import {
  getParsedUrlBundle,
  getFaviconUrl
} from '../shared/url-utils.js';

function getActiveLang(state) {
  const browserUiLang =
    typeof chrome !== 'undefined' && chrome?.i18n?.getUILanguage
      ? chrome.i18n.getUILanguage()
      : 'zh-CN';
  return resolveUiLanguage(state?.settings?.uiLanguage || 'auto', browserUiLang);
}

const SWEEP_ALARM_NAME = 'tabpulse-periodic-sweep';
const MCP_HEARTBEAT_ALARM = 'tabpulse-mcp-keepalive';
const SESSION_REVIEW_KEY = 'tabpulse_review_session_v1';

let appState = null;
let hydratePromise = null;
let saveDebounceTimer = null;

let reviewLockSet = new Set();
let activeReviewTabId = null;
const knownQuarantinedTabIds = new Set();

let bulkMutationDepth = 0;
let externalSyncTimer = null;
const quarantineTitleTimers = new Map();
let pendingQuickSearchFocus = false;
let lastBadgeText = null;

let mcpSocket = null;
let mcpConnected = false;
let mcpConnectAttemptInFlight = false;
let mcpOfflineCircuitTripped = false;
const mcpPendingApprovalCallbacks = new Map();

// 实时追踪当前打开的侧边栏连接 (port -> { windowId, activePane, viewMode })
const sidePanelPorts = new Map();
// 防止快速连击对同一个 tabId 重复执行审阅写操作
const recentHandledActionTabIds = new Set();

function markTabRecentlyHandled(tabId, ttlMs = 1200) {
  if (typeof tabId !== 'number') return;
  recentHandledActionTabIds.add(tabId);
  setTimeout(() => recentHandledActionTabIds.delete(tabId), ttlMs);
}

function getReviewSessionForWindow(windowId) {
  for (const sess of sidePanelPorts.values()) {
    if (sess.activePane === 'review' && (sess.windowId === windowId || !sess.windowId)) {
      return sess;
    }
  }
  return null;
}

function canInjectContentScriptUrl(url = '') {
  const s = String(url || '').toLowerCase();
  return s.startsWith('http://') || s.startsWith('https://') || s.startsWith('file://');
}

const SNAPSHOT_TTL_MS = 35;
const windowSnapshots = new Map();

function invalidateWindowSnapshot(windowId = null) {
  if (typeof windowId === 'number') {
    windowSnapshots.delete(windowId);
  } else {
    windowSnapshots.clear();
  }
}

async function getWindowSnapshot(windowId, forceFresh = false) {
  const now = Date.now();
  if (!forceFresh) {
    const cached = windowSnapshots.get(windowId);
    if (cached && now - cached.ts <= SNAPSHOT_TTL_MS) {
      return cached;
    }
  }
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId }).catch(() => [])
  ]);
  const snap = { tabs, groups, ts: Date.now() };
  windowSnapshots.set(windowId, snap);
  return snap;
}

async function loadReviewSession() {
  try {
    if (chrome?.storage?.session) {
      const raw = await chrome.storage.session.get(SESSION_REVIEW_KEY);
      const data = raw?.[SESSION_REVIEW_KEY];
      if (data) {
        reviewLockSet = new Set(Array.isArray(data.lockedIds) ? data.lockedIds : []);
        activeReviewTabId = typeof data.activeReviewTabId === 'number' ? data.activeReviewTabId : null;
      }
    }
  } catch {
    // ignore
  }
}

function persistReviewSessionAsync() {
  try {
    if (chrome?.storage?.session) {
      chrome.storage.session
        .set({
          [SESSION_REVIEW_KEY]: {
            lockedIds: [...reviewLockSet],
            activeReviewTabId
          }
        })
        .catch(() => {});
    }
  } catch {
    // ignore
  }
}

function markStateDirty(delayMs = 1200) {
  if (!appState) return;
  if (saveDebounceTimer) return;
  saveDebounceTimer = setTimeout(() => {
    saveDebounceTimer = null;
    if (appState) {
      appState.urlTimestampCache = pruneUrlCache(appState.urlTimestampCache);
      appState.operationLedger = pruneOperationLedger(
        appState.operationLedger,
        appState.settings.undoRetentionDays
      );
      saveAppState(appState).catch(() => {});
    }
  }, delayMs);
}

async function flushStateNow(forceAgeSweep = false) {
  if (!appState) return;
  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
  appState.urlTimestampCache = pruneUrlCache(appState.urlTimestampCache, 2500, 30, Date.now(), forceAgeSweep);
  appState.operationLedger = pruneOperationLedger(
    appState.operationLedger,
    appState.settings.undoRetentionDays
  );
  await saveAppState(appState);
}

function broadcastUiRefresh(reason = 'state_changed') {
  chrome.runtime.sendMessage({ type: 'TABPULSE_REFRESH', reason }).catch(() => {});
}

function applyBadgeDisplayFast(staleCount, pendingInteractiveCount = 0) {
  let nextText = '';
  let bgColor = '#D96B52';

  if (pendingInteractiveCount > 0) {
    nextText = `审${pendingInteractiveCount}`;
    bgColor = '#7A63B6';
  } else if (staleCount > 0) {
    nextText = staleCount > 99 ? '99+' : String(staleCount);
    bgColor = '#D96B52';
  }

  if (nextText === lastBadgeText) return;
  lastBadgeText = nextText;
  chrome.action.setBadgeText({ text: nextText }).catch(() => {});
  if (nextText) {
    chrome.action.setBadgeBackgroundColor({ color: bgColor }).catch(() => {});
    if (chrome.action.setBadgeTextColor) {
      chrome.action.setBadgeTextColor({ color: '#FFFDF8' }).catch(() => {});
    }
  }
}

function shouldDiscardOnQuarantine(settings) {
  return settings?.quarantineMemoryMode === 'discard-to-disk';
}

async function discardTabsToDiskWithSnapshot(tabsToDiscard, state) {
  if (!Array.isArray(tabsToDiscard) || tabsToDiscard.length === 0) return 0;
  const now = Date.now();
  const tasks = [];
  for (const t of tabsToDiscard) {
    if (!t || t.active || t.discarded || t.audible || t.pinned || getParsedUrlBundle(t.url).isInternal) {
      continue;
    }
    state.diskTabSnapshots[t.id] = {
      url: t.url,
      title: t.title || '',
      favIconUrl: t.favIconUrl || '',
      cachedAt: now
    };
    tasks.push(chrome.tabs.discard(t.id).catch(() => {}));
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
  return tasks.length;
}

/* ==================== 7 天多步操作可撤销账本辅助函数 ==================== */

function createEmptyUndoSnapshot() {
  return {
    movedTabs: [],          // [{ tabId, url, prevGroupId, prevGroupTitle, prevGroupColor }]
    closedTabsToReopen: [], // [{ url, title, pinned, prevGroupId, prevGroupTitle, prevGroupColor, wasInQuarantine }]
    addedStashIds: [],
    createdTabIds: [],
    protectionChanges: [],  // [{ normUrl, prevEntry }]
    pinChanges: []          // [{ tabId, url, prevPinned }]
  };
}

function pushOperationLedgerEntry(state, { category = 'manual', actionTitle, itemCount = 1, snapshot }) {
  if (!snapshot) return null;
  const hasAnyReversibleData =
    snapshot.movedTabs?.length > 0 ||
    snapshot.closedTabsToReopen?.length > 0 ||
    snapshot.addedStashIds?.length > 0 ||
    snapshot.createdTabIds?.length > 0 ||
    snapshot.protectionChanges?.length > 0 ||
    snapshot.pinChanges?.length > 0;

  if (!hasAnyReversibleData) return null;

  const entry = {
    opId: `op_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    category, // 'ai' | 'mcp' | 'manual'
    actionTitle: stripMarkdownToPlain(actionTitle || '标签操作', 56),
    itemCount,
    undone: false,
    undoneAt: null,
    snapshot
  };

  if (!Array.isArray(state.operationLedger)) state.operationLedger = [];
  state.operationLedger.unshift(entry);
  state.operationLedger = pruneOperationLedger(
    state.operationLedger,
    state.settings.undoRetentionDays
  );
  return entry;
}

function captureTabCloseForUndo(snapshot, tab, groupById, qGroupId) {
  if (!tab || getParsedUrlBundle(tab.url).isInternal) return;
  const prevGid = typeof tab.groupId === 'number' ? tab.groupId : -1;
  const prevGrp = prevGid > -1 ? groupById.get(prevGid) : null;
  snapshot.closedTabsToReopen.push({
    url: tab.url,
    title: tab.title || '',
    pinned: Boolean(tab.pinned),
    prevGroupId: prevGid,
    prevGroupTitle: prevGrp?.title || '',
    prevGroupColor: prevGrp?.color || 'grey',
    wasInQuarantine: qGroupId > -1 && prevGid === qGroupId
  });
}

function captureTabMoveForUndo(snapshot, tab, groupById, qGroupId = -1) {
  if (!tab) return;
  const prevGid = typeof tab.groupId === 'number' ? tab.groupId : -1;
  const prevGrp = prevGid > -1 ? groupById.get(prevGid) : null;
  const wasInQuarantine =
    (qGroupId > -1 && prevGid === qGroupId) ||
    String(prevGrp?.title || '').trim().startsWith('⏳ 待清理') ||
    String(prevGrp?.title || '').trim().startsWith('⏳ Quarantine');
  snapshot.movedTabs.push({
    tabId: tab.id,
    url: tab.url || '',
    prevGroupId: prevGid,
    prevGroupTitle: prevGrp?.title || '',
    prevGroupColor: prevGrp?.color || 'grey',
    wasInQuarantine
  });
}

async function ensureHydrated() {
  if (appState) return appState;
  if (hydratePromise) return hydratePromise;

  hydratePromise = (async () => {
    await loadReviewSession();
    const loaded = await loadAppState();
    const [allTabs, allGroups] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabGroups.query({}).catch(() => [])
    ]);
    const booted = bootstrapTabs({
      tabs: allTabs,
      storedTimestamps: loaded.tabTimestamps,
      urlTimestampCache: loaded.urlTimestampCache,
      reviewLockSet,
      now: Date.now()
    });
    loaded.tabTimestamps = booted.tabTimestamps;
    loaded.urlTimestampCache = booted.urlTimestampCache;
    appState = loaded;

    const qGroupIds = new Set();
    const prefix = (appState.settings.quarantineGroupTitle || '⏳ 待清理').trim();
    for (const g of allGroups) {
      const gTitle = typeof g.title === 'string' ? g.title.trim() : '';
      if (
        Object.values(appState.quarantineGroupMap).includes(g.id) ||
        (gTitle && (gTitle.startsWith(prefix) || gTitle.startsWith('⏳ 待清理') || gTitle.startsWith('⏳ Quarantine')))
      ) {
        qGroupIds.add(g.id);
        if (typeof g.windowId === 'number') {
          appState.quarantineGroupMap[g.windowId] = g.id;
        }
      }
    }
    for (const t of allTabs) {
      if (qGroupIds.has(t.groupId)) knownQuarantinedTabIds.add(t.id);
    }

    markStateDirty(400);
    if (appState.settings.aiConfig?.enableLocalMcpBridge) {
      ensureMcpBridgeConnection({ manual: false });
    } else if (chrome?.alarms?.clear) {
      chrome.alarms.clear(MCP_HEARTBEAT_ALARM).catch(() => {});
    }
    return appState;
  })();

  try {
    return await hydratePromise;
  } finally {
    hydratePromise = null;
  }
}

function findWindowQuarantineGroupId(windowId, windowGroups, state) {
  const mappedId = state.quarantineGroupMap?.[windowId];
  if (typeof mappedId === 'number' && windowGroups.some((g) => g.id === mappedId)) {
    return mappedId;
  }
  const prefix = (state.settings.quarantineGroupTitle || '⏳ 待清理').trim();
  const matched = windowGroups.find((g) => {
    const gTitle = typeof g.title === 'string' ? g.title.trim() : '';
    return gTitle && (gTitle.startsWith(prefix) || gTitle.startsWith('⏳ 待清理') || gTitle.startsWith('⏳ Quarantine'));
  });
  if (matched) {
    state.quarantineGroupMap[windowId] = matched.id;
    return matched.id;
  }
  return -1;
}

async function resolveCurrentWindowId(preferredWindowId) {
  if (typeof preferredWindowId === 'number' && preferredWindowId > -1) {
    return preferredWindowId;
  }
  const win = await chrome.windows.getLastFocused({ populate: false }).catch(() => null);
  if (win?.id) return win.id;
  const wins = await chrome.windows.getAll({ populate: false });
  return wins[0]?.id ?? chrome.windows.WINDOW_ID_CURRENT;
}

async function updateActionBadge(windowId) {
  try {
    const state = await ensureHydrated();
    const targetWinId = await resolveCurrentWindowId(windowId);
    const { tabs, groups } = await getWindowSnapshot(targetWinId);
    const qGroupId = findWindowQuarantineGroupId(targetWinId, groups, state);
    const now = Date.now();

    let staleCount = 0;
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i];
      const meta = computeIdleMeta({
        tab,
        record: state.tabTimestamps[tab.id],
        settings: state.settings,
        quarantineGroupId: qGroupId,
        reviewLockSet,
        protectedUrls: state.protectedUrls,
        now
      });
      if (meta.isQuarantined || meta.shouldQuarantine) {
        staleCount += 1;
      }
    }
    const interactiveCount =
      (state.pendingApprovals?.length || 0) + (state.pendingQuestions?.length || 0);
    applyBadgeDisplayFast(staleCount, interactiveCount);
  } catch {
    // ignore
  }
}

function scheduleExternalSync(windowId, reason = 'coalesced_event', delayMs = 45) {
  if (bulkMutationDepth > 0) return;
  if (externalSyncTimer) {
    clearTimeout(externalSyncTimer);
  }
  externalSyncTimer = setTimeout(async () => {
    externalSyncTimer = null;
    invalidateWindowSnapshot(windowId);
    await updateActionBadge(windowId);
    broadcastUiRefresh(reason);
  }, delayMs);
}

async function refreshQuarantineGroupAppearance(windowId, qGroupId, state, preloadedTabs = null) {
  if (typeof qGroupId !== 'number' || qGroupId < 0) return;
  try {
    const groupTabs = preloadedTabs
      ? preloadedTabs.filter((t) => t.groupId === qGroupId)
      : await chrome.tabs.query({ windowId, groupId: qGroupId });

    if (groupTabs.length === 0) {
      delete state.quarantineGroupMap[windowId];
      return;
    }
    const baseTitle = (state.settings.quarantineGroupTitle || '⏳ 待清理').trim();
    const hasActiveInside = groupTabs.some((t) => t.active);
    const updateProps = {
      title: `${baseTitle} (${groupTabs.length})`,
      color: state.settings.quarantineGroupColor || 'orange'
    };
    if (!hasActiveInside) {
      updateProps.collapsed = true;
    }
    await chrome.tabGroups.update(qGroupId, updateProps).catch(() => {});
  } catch {
    // ignore
  }
}

function scheduleQuarantineTitleSync(windowId, qGroupId, delayMs = 160) {
  if (typeof qGroupId !== 'number' || qGroupId < 0) return;
  const prev = quarantineTitleTimers.get(windowId);
  if (prev) clearTimeout(prev);
  quarantineTitleTimers.set(
    windowId,
    setTimeout(async () => {
      quarantineTitleTimers.delete(windowId);
      if (!appState) return;
      await refreshQuarantineGroupAppearance(windowId, qGroupId, appState);
    }, delayMs)
  );
}

/* ==================== 后台窗口巡检 ==================== */

async function sweepWindow(windowId, { manual = false } = {}) {
  const state = await ensureHydrated();
  const targetWinId = await resolveCurrentWindowId(windowId);

  bulkMutationDepth += 1;
  try {
    const { tabs: initialTabs, groups: initialGroups } = await getWindowSnapshot(targetWinId, true);
    let qGroupId = findWindowQuarantineGroupId(targetWinId, initialGroups, state);
    const now = Date.now();

    const booted = bootstrapTabs({
      tabs: initialTabs,
      storedTimestamps: state.tabTimestamps,
      urlTimestampCache: state.urlTimestampCache,
      reviewLockSet,
      now
    });
    state.tabTimestamps = booted.tabTimestamps;
    state.urlTimestampCache = booted.urlTimestampCache;

    const autoJoinedIdSet = new Set();

    if (state.settings.autoJoinExistingGroups) {
      const looseCandidates = initialTabs.filter((t) => {
        if (typeof t.groupId === 'number' && t.groupId > -1) return false;
        if (t.pinned) return false;
        // 若用户对该单页开启了📌原地持久免清理锁，尊重其独立单页保留意愿，不自动塞进组里
        const norm = getParsedUrlBundle(t.url || '').normStripped;
        if (norm && state.protectedUrls?.[norm]) return false;
        return manual || !t.active;
      });
      const matches = findExistingGroupMatches({
        ungroupedTabs: looseCandidates,
        tabGroups: initialGroups,
        allTabs: initialTabs,
        domainRules: state.settings.domainRules,
        quarantineGroupId: qGroupId
      });

      const byGroup = new Map();
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        let bucket = byGroup.get(m.targetGroup.id);
        if (!bucket) {
          bucket = { group: m.targetGroup, items: [] };
          byGroup.set(m.targetGroup.id, bucket);
        }
        bucket.items.push(m);
      }

      const groupOps = [];
      for (const [gid, { group, items }] of byGroup.entries()) {
        const ids = items.map((m) => m.tab.id);
        for (const id of ids) autoJoinedIdSet.add(id);
        groupOps.push(
          chrome.tabs
            .group({ groupId: gid, tabIds: ids })
            .then(() => {
              for (const m of items) {
                state.recentAutoJoinLogs.unshift({
                  id: `join_${now}_${m.tab.id}`,
                  tabId: m.tab.id,
                  title: m.tab.title || m.tab.url,
                  url: m.tab.url,
                  groupId: gid,
                  groupTitle: group.title || '未命名组',
                  reason: m.matchedKey,
                  timestamp: now
                });
              }
            })
            .catch(() => {})
        );
      }
      if (groupOps.length > 0) {
        await Promise.allSettled(groupOps);
        state.recentAutoJoinLogs = state.recentAutoJoinLogs.slice(0, 15);
      }
    }

    if (state.settings.autoQuarantine || manual) {
      const toQuarantineTabs = [];
      const existingQuarantineTabs = [];

      for (let i = 0; i < initialTabs.length; i++) {
        const tab = initialTabs[i];
        if (autoJoinedIdSet.has(tab.id)) continue;

        if (qGroupId > -1 && tab.groupId === qGroupId) {
          existingQuarantineTabs.push(tab);
          knownQuarantinedTabIds.add(tab.id);
          continue;
        }

        const meta = computeIdleMeta({
          tab,
          record: state.tabTimestamps[tab.id],
          settings: state.settings,
          quarantineGroupId: qGroupId,
          reviewLockSet,
          protectedUrls: state.protectedUrls,
          now
        });
        if (meta.shouldQuarantine) {
          toQuarantineTabs.push(tab);
        }
      }

      if (toQuarantineTabs.length > 0) {
        const toQuarantineIds = toQuarantineTabs.map((t) => t.id);
        try {
          if (qGroupId > -1) {
            await chrome.tabs.group({ groupId: qGroupId, tabIds: toQuarantineIds });
          } else {
            qGroupId = await chrome.tabs.group({
              createProperties: { windowId: targetWinId },
              tabIds: toQuarantineIds
            });
            state.quarantineGroupMap[targetWinId] = qGroupId;
            if (chrome.tabGroups?.move) {
              await chrome.tabGroups.move(qGroupId, { index: -1 }).catch(() => {});
            }
          }
          for (const t of toQuarantineTabs) {
            t.groupId = qGroupId;
            knownQuarantinedTabIds.add(t.id);
          }
        } catch {
          // ignore
        }
      }

      const allQuarantineTabs = [...existingQuarantineTabs, ...toQuarantineTabs];
      if (qGroupId > -1 && allQuarantineTabs.length > 0) {
        const updateAppearancePromise = refreshQuarantineGroupAppearance(
          targetWinId,
          qGroupId,
          state,
          allQuarantineTabs
        );

        let discardPromise = Promise.resolve();
        if (shouldDiscardOnQuarantine(state.settings)) {
          discardPromise = discardTabsToDiskWithSnapshot(allQuarantineTabs, state);
        }

        await Promise.all([updateAppearancePromise, discardPromise]);

        // 手动归拢或新增了待清理页时，自动将待清理组内的物理标签顺序也按相关分类排在一起
        if (manual || toQuarantineTabs.length > 0) {
          await reorderQuarantineTabsByCategoryInWindow(targetWinId, state).catch(() => {});
        }
      }
    }

    if (state.settings.autoCreateNewClusterGroups) {
      const remainingUngrouped = initialTabs.filter(
        (t) =>
          !autoJoinedIdSet.has(t.id) &&
          !knownQuarantinedTabIds.has(t.id) &&
          (typeof t.groupId !== 'number' || t.groupId === -1) &&
          !t.pinned
      );
      const clusters = clusterUngroupedTabs({
        tabs: remainingUngrouped,
        minClusterSize: state.settings.minClusterSize
      });
      for (const c of clusters) {
        try {
          const newGid = await chrome.tabs.group({
            createProperties: { windowId: targetWinId },
            tabIds: c.tabIds
          });
          const hasActive = remainingUngrouped.some((t) => c.tabIds.includes(t.id) && t.active);
          await chrome.tabGroups.update(newGid, {
            title: c.suggestedTitle,
            color: 'blue',
            collapsed: !hasActive
          });
        } catch {
          // ignore
        }
      }
    }
  } finally {
    bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
    invalidateWindowSnapshot(targetWinId);
  }

  markStateDirty(500);
  await updateActionBadge(targetWinId);
}

/* ==================== 构造窗口上下文与侧边栏视图模型 ==================== */

async function buildWindowContext(requestedWindowId, forceFresh = false) {
  const state = await ensureHydrated();
  const windowId = await resolveCurrentWindowId(requestedWindowId);
  const { tabs, groups: tabGroups } = await getWindowSnapshot(windowId, forceFresh);
  const now = Date.now();

  const booted = bootstrapTabs({
    tabs,
    storedTimestamps: state.tabTimestamps,
    urlTimestampCache: state.urlTimestampCache,
    reviewLockSet,
    now
  });
  state.tabTimestamps = booted.tabTimestamps;
  state.urlTimestampCache = booted.urlTimestampCache;

  const qGroupId = findWindowQuarantineGroupId(windowId, tabGroups, state);
  const runtimeGetUrl = (path) => chrome.runtime.getURL(path);
  const lang = getActiveLang(state);
  const isEn = lang === 'en';

  const idleMetasByTabId = {};
  const enrichedById = new Map();
  const enrichedTabs = new Array(tabs.length);
  const rawUngrouped = [];
  let discardedCount = 0;

  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    if (qGroupId > -1 && tab.groupId === qGroupId) {
      knownQuarantinedTabIds.add(tab.id);
    } else {
      knownQuarantinedTabIds.delete(tab.id);
    }

    const idleMeta = computeIdleMeta({
      tab,
      record: state.tabTimestamps[tab.id],
      settings: state.settings,
      quarantineGroupId: qGroupId,
      reviewLockSet,
      protectedUrls: state.protectedUrls,
      lang,
      now
    });
    idleMetasByTabId[tab.id] = idleMeta;

    const bundle = getParsedUrlBundle(tab.url || '');
    const dom = bundle.domainProfile;
    if (tab.discarded) discardedCount += 1;

    const groupId = typeof tab.groupId === 'number' ? tab.groupId : -1;
    if (groupId === -1 && !tab.pinned) {
      rawUngrouped.push(tab);
    }

    const diskSnap = state.diskTabSnapshots?.[tab.id];
    const enriched = {
      id: tab.id,
      windowId: tab.windowId,
      index: tab.index,
      title: tab.title || diskSnap?.title || tab.url || (isEn ? 'Untitled Tab' : '未命名标签页'),
      url: tab.url || diskSnap?.url || '',
      normUrl: bundle.normStripped || '',
      favIconUrl: getFaviconUrl(tab, runtimeGetUrl) || diskSnap?.favIconUrl || '',
      host: dom.hostWithPort || (bundle.isInternal ? (isEn ? 'Browser Page' : '浏览器页面') : (isEn ? 'Local File' : '本地页面')),
      active: Boolean(tab.active),
      pinned: Boolean(tab.pinned),
      audible: Boolean(tab.audible),
      discarded: Boolean(tab.discarded),
      isUrlProtected: Boolean(idleMeta.isUrlProtected),
      isDomainExempt: Boolean(idleMeta.isDomainExempt),
      matchedExemptPattern: idleMeta.matchedExemptPattern || null,
      groupId,
      idleMeta
    };
    enrichedTabs[i] = enriched;
    enrichedById.set(tab.id, enriched);
  }

  return {
    state,
    windowId,
    tabs,
    tabGroups,
    quarantineGroupId: qGroupId,
    enrichedTabs,
    enrichedById,
    rawUngrouped,
    idleMetasByTabId,
    discardedCount
  };
}

async function buildDashboardViewModel(requestedWindowId, forceFresh = false) {
  const ctx = await buildWindowContext(requestedWindowId, forceFresh);
  const {
    state,
    windowId,
    tabs,
    tabGroups,
    quarantineGroupId: qGroupId,
    enrichedTabs,
    enrichedById,
    rawUngrouped,
    idleMetasByTabId,
    discardedCount
  } = ctx;

  const reviewQueue = enrichedTabs
    .filter((t) => t.idleMeta.isQuarantined || t.idleMeta.shouldQuarantine)
    .sort((a, b) => b.idleMeta.idleMs - a.idleMeta.idleMs);

  const pendingInteractiveCount =
    (state.pendingApprovals?.length || 0) + (state.pendingQuestions?.length || 0);
  applyBadgeDisplayFast(reviewQueue.length, pendingInteractiveCount);

  if (activeReviewTabId && !reviewQueue.some((t) => t.id === activeReviewTabId)) {
    activeReviewTabId = reviewQueue[0]?.id ?? null;
    persistReviewSessionAsync();
  }

  const groupBuckets = new Map();
  for (let i = 0; i < tabGroups.length; i++) {
    const g = tabGroups[i];
    if (g.id !== qGroupId) groupBuckets.set(g.id, []);
  }
  const ungroupedTabs = [];
  for (let i = 0; i < enrichedTabs.length; i++) {
    const et = enrichedTabs[i];
    if (et.groupId === -1) {
      ungroupedTabs.push(et);
    } else if (groupBuckets.has(et.groupId)) {
      groupBuckets.get(et.groupId).push(et);
    }
  }
  ungroupedTabs.sort((a, b) => b.idleMeta.idleMs - a.idleMeta.idleMs);

  const lang = getActiveLang(state);
  const isEn = lang === 'en';

  const protectedGroups = [];
  for (let i = 0; i < tabGroups.length; i++) {
    const group = tabGroups[i];
    if (group.id === qGroupId) continue;
    const members = groupBuckets.get(group.id) || [];
    members.sort((a, b) => b.idleMeta.idleMs - a.idleMeta.idleMs);
    const oldest = members[0]?.idleMeta || null;
    protectedGroups.push({
      id: group.id,
      title: group.title || (isEn ? 'Unnamed Group' : '未命名分组'),
      color: group.color || 'grey',
      collapsed: Boolean(group.collapsed),
      tabCount: members.length,
      oldestIdleText: oldest ? oldest.idleText : (isEn ? 'just now' : '刚刚'),
      oldestCompactIdle: oldest ? oldest.compactIdleText : '<1m',
      oldestHeatLevel: oldest ? oldest.heatLevel : 'fresh',
      tabs: members
    });
  }

  const unprotectedLoose = rawUngrouped.filter((t) => {
    const norm = getParsedUrlBundle(t.url || '').normStripped;
    return !(norm && state.protectedUrls?.[norm]);
  });

  const existingMatches = findExistingGroupMatches({
    ungroupedTabs: unprotectedLoose,
    tabGroups,
    allTabs: tabs,
    domainRules: state.settings.domainRules,
    quarantineGroupId: qGroupId
  });

  const matchBuckets = new Map();
  const matchedTabIds = new Set();
  for (let i = 0; i < existingMatches.length; i++) {
    const m = existingMatches[i];
    matchedTabIds.add(m.tab.id);
    let bucket = matchBuckets.get(m.targetGroup.id);
    if (!bucket) {
      bucket = {
        groupId: m.targetGroup.id,
        groupTitle: m.targetGroup.title || '现有组',
        groupColor: m.targetGroup.color || 'blue',
        reason: m.matchedKey,
        tabs: []
      };
      matchBuckets.set(m.targetGroup.id, bucket);
    }
    const enriched = enrichedById.get(m.tab.id);
    if (enriched) bucket.tabs.push(enriched);
  }
  const existingGroupSuggestions = [...matchBuckets.values()];

  const remainingForLocalCluster =
    matchedTabIds.size > 0
      ? unprotectedLoose.filter((t) => !matchedTabIds.has(t.id))
      : unprotectedLoose;

  const rawLocalClusters = clusterUngroupedTabs({
    tabs: remainingForLocalCluster,
    minClusterSize: state.settings.minClusterSize,
    lang
  });
  const localClusters = rawLocalClusters.map((c) => ({
    ...c,
    tabs: c.tabIds.map((id) => enrichedById.get(id)).filter(Boolean)
  }));

  const openUngroupedIdSet = new Set(ungroupedTabs.map((t) => t.id));
  const aiClusters = (state.aiClustersCache || [])
    .map((c) => {
      const aliveIds = (c.tabIds || []).filter((id) => openUngroupedIdSet.has(id));
      const aliveTabs = aliveIds.map((id) => enrichedById.get(id)).filter(Boolean);
      const matchedExisting = c.matchExistingGroup
        ? protectedGroups.find(
            (g) => g.title.trim().toLowerCase() === String(c.matchExistingGroup).trim().toLowerCase()
          )
        : null;
      return {
        ...c,
        existingGroupId: matchedExisting?.id || null,
        tabIds: aliveIds,
        tabs: aliveTabs
      };
    })
    .filter((c) => c.tabs.length >= 2);

  const quarantineCategorized = categorizeQuarantineTabs({
    reviewTabs: reviewQueue,
    tabGroups,
    allTabs: tabs,
    domainRules: state.settings.domainRules,
    quarantineGroupId: qGroupId,
    aiClusters: state.quarantineAiClustersCache || [],
    lang
  });

  const rawNoise = scanNoiseTabs({
    tabs,
    idleMetasByTabId,
    settings: state.settings,
    quarantineGroupId: qGroupId
  });
  const noiseReport = {
    duplicateGroupCount: rawNoise.duplicateGroups.length,
    duplicateTabCount: rawNoise.duplicateCloseIds.length,
    duplicateCloseIds: rawNoise.duplicateCloseIds,
    duplicateGroups: rawNoise.duplicateGroups.map((dg) => ({
      normUrl: dg.normUrl,
      title: dg.title,
      keepTab: enrichedById.get(dg.keepTab.id) || dg.keepTab,
      removeTabs: dg.removeTabs.map((rt) => enrichedById.get(rt.id) || rt)
    })),
    expiredSearchCount: rawNoise.expiredSearchIds.length,
    expiredSearchIds: rawNoise.expiredSearchIds,
    expiredSearchTabs: rawNoise.expiredSearchIds.map((id) => enrichedById.get(id)).filter(Boolean),
    blankTabCount: rawNoise.blankTabIds.length,
    blankTabIds: rawNoise.blankTabIds,
    uniqueQuickCleanIds: rawNoise.uniqueQuickCleanIds,
    totalNoiseCount: rawNoise.totalNoiseCount
  };

  const estimatedSavedMb = discardedCount * (Number(state.settings.estimatedMbPerDiscardedTab) || 55);
  const prunedLedger = pruneOperationLedger(state.operationLedger, state.settings.undoRetentionDays);

  // 跨窗口标签总览：抓取其他已打开的普通浏览器窗口标签，支持跨窗口秒搜、一键切过去或拉到当前窗口
  let otherWindowTabs = [];
  if (chrome?.tabs?.query) {
    const [allNormalTabs, allNormalGroups] = await Promise.all([
      chrome.tabs.query({ windowType: 'normal' }).catch(() => []),
      chrome.tabGroups?.query ? chrome.tabGroups.query({}).catch(() => []) : Promise.resolve([])
    ]);
    const extGroupMap = new Map(allNormalGroups.map((g) => [g.id, g]));
    const extWinOrder = [];
    const extWinNumMap = new Map();
    const runtimeGetUrl = (p) => chrome.runtime.getURL(p);

    for (const et of allNormalTabs) {
      if (!et || typeof et.windowId !== 'number' || et.windowId === windowId) continue;
      const eb = getParsedUrlBundle(et.url || '');
      if (eb.isNewTab) continue;
      if (!extWinNumMap.has(et.windowId)) {
        extWinOrder.push(et.windowId);
        extWinNumMap.set(et.windowId, extWinOrder.length + 1);
      }
      const grp = typeof et.groupId === 'number' && et.groupId > -1 ? extGroupMap.get(et.groupId) : null;
      const idleRec = state.tabTimestamps[et.id];
      const extMeta = computeIdleMeta({
        tab: et,
        record: idleRec,
        settings: state.settings,
        quarantineGroupId: state.quarantineGroupMap[et.windowId] ?? -1,
        protectedUrls: state.protectedUrls,
        lang,
        now
      });
      otherWindowTabs.push({
        id: et.id,
        windowId: et.windowId,
        windowNumber: extWinNumMap.get(et.windowId),
        title: et.title || et.url || 'Untitled',
        url: et.url || '',
        host: eb.domainProfile.hostWithPort || (eb.isInternal ? (isEn ? 'Browser Page' : '浏览器页面') : (isEn ? 'Local File' : '本地页面')),
        favIconUrl: getFaviconUrl(et, runtimeGetUrl),
        groupId: typeof et.groupId === 'number' ? et.groupId : -1,
        groupTitle: grp?.title || '',
        groupColor: grp?.color || 'grey',
        pinned: Boolean(et.pinned),
        discarded: Boolean(et.discarded),
        compactIdleText: extMeta.compactIdleText,
        heatLevel: extMeta.heatLevel
      });
    }
  }

  const consumeSearchFocus = pendingQuickSearchFocus;
  pendingQuickSearchFocus = false;

  const hasLocalFileInReview = reviewQueue.some((t) => String(t.url || '').toLowerCase().startsWith('file:'));
  let fileSchemeAllowed = true;
  if (hasLocalFileInReview && chrome?.extension?.isAllowedFileSchemeAccess) {
    fileSchemeAllowed = await chrome.extension.isAllowedFileSchemeAccess().catch(() => true);
  }

  // 向前端传输时剔除深层 sessionMessages 大数组减少序列化开销
  const uiApprovals = (state.pendingApprovals || []).map(({ sessionMessages, rawWriteToolCalls, ...rest }) => rest);
  const uiQuestions = (state.pendingQuestions || []).map(({ sessionMessages, ...rest }) => rest);

  return {
    windowId,
    quarantineGroupId: qGroupId,
    mcpConnected,
    fileSchemeAllowed,
    needsFileAccessPrompt: Boolean(hasLocalFileInReview && !fileSchemeAllowed),
    focusQuickSearchOnLoad: consumeSearchFocus,
    settings: state.settings,
    activeReviewTabId,
    reviewLockedIds: [...reviewLockSet],
    stats: {
      totalTabs: enrichedTabs.length,
      otherWindowTabCount: otherWindowTabs.length,
      protectedGroupCount: protectedGroups.length,
      protectedSingleTabCount: Object.keys(state.protectedUrls || {}).length,
      ungroupedCount: ungroupedTabs.length,
      staleReviewCount: reviewQueue.length,
      discardedCount,
      estimatedSavedMb
    },
    reviewQueue,
    reviewCategories: quarantineCategorized.categories,
    reviewCategoryOrderedIds: quarantineCategorized.orderedTabIds,
    protectedGroups,
    ungroupedTabs,
    otherWindowTabs,
    existingGroupSuggestions,
    recentAutoJoinLogs: (state.recentAutoJoinLogs || []).slice(0, 5),
    localClusters,
    aiClusters,
    noiseReport,
    stashItems: state.stashItems || [],
    windowSnapshots: state.windowSnapshots || [],
    pendingApprovals: uiApprovals,
    pendingQuestions: uiQuestions,
    aiHistoryLogs: (state.aiHistoryLogs || []).slice(0, 15),
    operationLedger: prunedLedger.slice(0, 60).map(({ snapshot, ...meta }) => meta)
  };
}

function buildStashRecord(tab, idleMeta, customTag = '') {
  const dom = getParsedUrlBundle(tab.url || '').domainProfile;
  const tags = [];
  if (customTag) tags.push(customTag);
  if (idleMeta?.isSearch) tags.push('搜索页');
  else if (dom.hostWithPort) tags.push(dom.hostWithPort.replace(/^www\./, '').split(':')[0]);

  return {
    id: `stash_${Date.now()}_${tab.id}_${Math.random().toString(36).slice(2, 6)}`,
    title: tab.title || tab.url || '未命名网页',
    url: tab.url,
    favIconUrl: tab.favIconUrl || '',
    domain: dom.hostWithPort || '网页',
    tags: [...new Set(tags)].slice(0, 3),
    savedAt: Date.now(),
    idleTextWhenSaved: idleMeta?.idleText || ''
  };
}

async function reorderQuarantineTabsByCategoryInWindow(targetWinId, state) {
  const ctx = await buildWindowContext(targetWinId, true);
  const qGroupId = ctx.quarantineGroupId;
  if (qGroupId === -1) {
    return { movedCount: 0, categoryCount: 0 };
  }

  const qTabs = ctx.enrichedTabs
    .filter((t) => t.groupId === qGroupId)
    .sort((a, b) => a.index - b.index);
  if (qTabs.length <= 1) {
    return { movedCount: 0, categoryCount: qTabs.length };
  }

  const categorized = categorizeQuarantineTabs({
    reviewTabs: qTabs,
    tabGroups: ctx.tabGroups,
    allTabs: ctx.tabs,
    domainRules: state.settings.domainRules,
    quarantineGroupId: qGroupId,
    aiClusters: state.quarantineAiClustersCache || []
  });

  const currentOrder = qTabs.map((t) => t.id);
  const desiredOrder = categorized.orderedTabIds;
  const alreadyOrdered =
    currentOrder.length === desiredOrder.length &&
    currentOrder.every((id, idx) => id === desiredOrder[idx]);

  if (alreadyOrdered || desiredOrder.length === 0) {
    return { movedCount: 0, categoryCount: categorized.categories.length };
  }

  const startIndex = Math.min(...qTabs.map((t) => t.index));
  const qGroupObj = ctx.tabGroups.find((g) => g.id === qGroupId);
  const wasCollapsed = qGroupObj ? Boolean(qGroupObj.collapsed) : true;

  bulkMutationDepth += 1;
  try {
    await chrome.tabs.move(desiredOrder, { index: startIndex });
    await chrome.tabs.group({ groupId: qGroupId, tabIds: desiredOrder }).catch(() => {});
    await chrome.tabGroups.update(qGroupId, { collapsed: wasCollapsed }).catch(() => {});
  } finally {
    bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
    invalidateWindowSnapshot(targetWinId);
  }

  return {
    movedCount: desiredOrder.length,
    categoryCount: categorized.categories.length
  };
}

async function lockAndFocusTab(tabId) {
  if (typeof tabId !== 'number') return;
  reviewLockSet.add(tabId);
  activeReviewTabId = tabId;
  persistReviewSessionAsync();
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
}

async function getOrderedReviewTabsForWindow(windowId, viewMode = 'category', forceFresh = false) {
  const ctx = await buildWindowContext(windowId, forceFresh);
  const rawQueue = ctx.enrichedTabs
    .filter((t) => t.idleMeta.isQuarantined || t.idleMeta.shouldQuarantine)
    .sort((a, b) => b.idleMeta.idleMs - a.idleMeta.idleMs);

  if (viewMode === 'time' || rawQueue.length <= 1) {
    return { ctx, orderedQueue: rawQueue };
  }

  const categorized = categorizeQuarantineTabs({
    reviewTabs: rawQueue,
    tabGroups: ctx.tabGroups,
    allTabs: ctx.tabs,
    domainRules: ctx.state.settings.domainRules,
    quarantineGroupId: ctx.quarantineGroupId,
    aiClusters: ctx.state.quarantineAiClustersCache || [],
    lang: getActiveLang(ctx.state)
  });

  const byId = new Map(rawQueue.map((t) => [t.id, t]));
  const ordered = [];
  const seen = new Set();
  for (const id of categorized.orderedTabIds || []) {
    const item = byId.get(id);
    if (item && !seen.has(id)) {
      seen.add(id);
      ordered.push(item);
    }
  }
  for (const item of rawQueue) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      ordered.push(item);
    }
  }
  return { ctx, orderedQueue: ordered };
}

function pickNextQuarantineTabId(orderedQueue, removingIds = [], preferredNextTabId = null) {
  const rmSet = new Set(removingIds);
  if (
    typeof preferredNextTabId === 'number' &&
    !rmSet.has(preferredNextTabId) &&
    orderedQueue.some((t) => t.id === preferredNextTabId)
  ) {
    return preferredNextTabId;
  }
  if (!Array.isArray(orderedQueue) || orderedQueue.length === 0) return null;
  let startIdx = orderedQueue.findIndex((t) => rmSet.has(t.id));
  if (startIdx === -1) startIdx = 0;
  for (let offset = 1; offset <= orderedQueue.length; offset++) {
    const candidate = orderedQueue[(startIdx + offset) % orderedQueue.length];
    if (candidate && !rmSet.has(candidate.id)) {
      return candidate.id;
    }
  }
  return null;
}

async function sendHudStateWithAutoInject(tab, hudState) {
  if (!tab || typeof tab.id !== 'number') return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'TABPULSE_REVIEW_HUD_SYNC', hudState });
  } catch {
    if (!hudState?.active || tab.discarded || !canInjectContentScriptUrl(tab.url)) return;
    if (!chrome?.scripting?.executeScript) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['src/content/review-hotkeys.js']
      });
      await chrome.tabs.sendMessage(tab.id, { type: 'TABPULSE_REVIEW_HUD_SYNC', hudState }).catch(() => {});
    } catch {
      // 例如本地 file:// 尚未开启允许访问文件网址或特殊受限页，静默忽略
    }
  }
}

async function buildHudStateForTab(windowId, tabId, prebuiltVm = null) {
  const state = await ensureHydrated();
  const sess = getReviewSessionForWindow(windowId);
  if (!sess) {
    return { active: false };
  }

  let orderedQueue = [];
  if (prebuiltVm) {
    if (sess.viewMode !== 'time' && Array.isArray(prebuiltVm.reviewCategories) && prebuiltVm.reviewCategories.length > 0) {
      const seen = new Set();
      for (const c of prebuiltVm.reviewCategories) {
        for (const t of c.tabs || []) {
          if (t && !seen.has(t.id)) {
            seen.add(t.id);
            orderedQueue.push(t);
          }
        }
      }
      for (const t of prebuiltVm.reviewQueue || []) {
        if (t && !seen.has(t.id)) {
          seen.add(t.id);
          orderedQueue.push(t);
        }
      }
    } else {
      orderedQueue = prebuiltVm.reviewQueue || [];
    }
  } else {
    const res = await getOrderedReviewTabsForWindow(windowId, sess.viewMode || 'category', false);
    orderedQueue = res.orderedQueue;
  }

  const idx = orderedQueue.findIndex((t) => t.id === tabId);
  if (idx === -1) {
    return { active: false };
  }

  reviewLockSet.add(tabId);
  activeReviewTabId = tabId;
  persistReviewSessionAsync();

  const currentItem = orderedQueue[idx];
  return {
    active: true,
    tabId,
    pos: idx + 1,
    total: orderedQueue.length,
    idleText: currentItem?.idleMeta?.idleText || '',
    lang: getActiveLang(state),
    theme: state.settings?.theme || 'warm-paper'
  };
}

async function syncWebpageReviewHudForWindow(windowId, prebuiltVm = null) {
  try {
    const targetWinId = await resolveCurrentWindowId(windowId);
    const activeTabs = await chrome.tabs.query({ windowId: targetWinId, active: true }).catch(() => []);
    const activeTab = activeTabs[0];
    if (!activeTab?.id) return null;
    const hudState = await buildHudStateForTab(targetWinId, activeTab.id, prebuiltVm);
    await sendHudStateWithAutoInject(activeTab, hudState);
    return hudState;
  } catch {
    return null;
  }
}

async function performSingleReviewDecision({
  windowId,
  tabId,
  action,
  preferredNextTabId = null,
  activateNextInBrowser = true
}) {
  const state = await ensureHydrated();
  const targetWinId = await resolveCurrentWindowId(windowId);

  if (recentHandledActionTabIds.has(tabId)) {
    const vmDup = await buildDashboardViewModel(targetWinId, true);
    await syncWebpageReviewHudForWindow(targetWinId, vmDup);
    return vmDup;
  }
  markTabRecentlyHandled(tabId);

  const sess = getReviewSessionForWindow(targetWinId);
  const viewMode = sess?.viewMode || 'category';
  const { ctx, orderedQueue } = await getOrderedReviewTabsForWindow(targetWinId, viewMode, true);
  const snapTabs = ctx.tabs;
  const snapGroups = ctx.tabGroups;
  const tab = snapTabs.find((t) => t.id === tabId) || null;
  const groupById = new Map(snapGroups.map((g) => [g.id, g]));
  const qGroupId = ctx.quarantineGroupId;
  const undoSnap = createEmptyUndoSnapshot();

  const resolvedNextId = pickNextQuarantineTabId(orderedQueue, [tabId], preferredNextTabId);
  if (typeof resolvedNextId === 'number') {
    reviewLockSet.add(resolvedNextId);
    activeReviewTabId = resolvedNextId;
  } else {
    activeReviewTabId = null;
  }

  bulkMutationDepth += 1;
  try {
    if (tab) {
      if (action === 'close_next' || action === 'stash_next') {
        if (action === 'stash_next' && !getParsedUrlBundle(tab.url).isInternal) {
          const idleMeta = computeIdleMeta({
            tab,
            record: state.tabTimestamps[tab.id],
            settings: state.settings,
            quarantineGroupId: qGroupId,
            reviewLockSet,
            protectedUrls: state.protectedUrls,
            lang: getActiveLang(state),
            now: Date.now()
          });
          const rec = buildStashRecord(tab, idleMeta);
          state.stashItems.unshift(rec);
          undoSnap.addedStashIds.push(rec.id);
        }
        captureTabCloseForUndo(undoSnap, tab, groupById, qGroupId);
        reviewLockSet.delete(tab.id);
        knownQuarantinedTabIds.delete(tab.id);
        delete state.tabTimestamps[tab.id];
        delete state.diskTabSnapshots[tab.id];

        // 先平滑切换到下一张待清理网页，再移除当前页，防止浏览器临时乱跳到相邻无关标签页！
        if (activateNextInBrowser && typeof resolvedNextId === 'number') {
          await chrome.tabs.update(resolvedNextId, { active: true }).catch(() => {});
        }
        await chrome.tabs.remove(tab.id).catch(() => {});
      } else if (action === 'keep_next') {
        captureTabMoveForUndo(undoSnap, tab, groupById, qGroupId);
        knownQuarantinedTabIds.delete(tab.id);
        const unlocked = unlockAndRefreshTab({
          tabId: tab.id,
          tabUrl: tab.url,
          tabTimestamps: state.tabTimestamps,
          urlTimestampCache: state.urlTimestampCache,
          reviewLockSet,
          now: Date.now()
        });
        state.tabTimestamps = unlocked.tabTimestamps;
        state.urlTimestampCache = unlocked.urlTimestampCache;

        if (qGroupId > -1 && tab.groupId === qGroupId) {
          await chrome.tabs.ungroup(tab.id).catch(() => {});
        }
        // 把当前页移出待清理后，立即在主窗口接着展示下一张还在待清理里的网页！
        if (activateNextInBrowser && typeof resolvedNextId === 'number') {
          await chrome.tabs.update(resolvedNextId, { active: true }).catch(() => {});
        }
      }
    } else if (activateNextInBrowser && typeof resolvedNextId === 'number') {
      await chrome.tabs.update(resolvedNextId, { active: true }).catch(() => {});
    }
  } finally {
    bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
    invalidateWindowSnapshot(targetWinId);
  }

  if (tab) {
    const verb = action === 'close_next' ? '审阅关闭' : action === 'stash_next' ? '审阅暂存并关' : '审阅保留移出';
    pushOperationLedgerEntry(state, {
      category: 'manual',
      actionTitle: `${verb}：${tab.title || tab.url}`,
      itemCount: 1,
      snapshot: undoSnap
    });
  }

  persistReviewSessionAsync();
  markStateDirty(action === 'stash_next' ? 150 : 500);
  if (qGroupId > -1) {
    scheduleQuarantineTitleSync(targetWinId, qGroupId, 100);
  }

  const vm = await buildDashboardViewModel(targetWinId, true);
  await syncWebpageReviewHudForWindow(targetWinId, vm);
  return vm;
}

/* ==================== AI / MCP 人工审批执行器 & 7 天任意单条独立撤销引擎 ==================== */

export async function executeApprovedAiPlan({ planId, approvedItemIds = null, requestedWindowId }) {
  const ctx = await buildWindowContext(requestedWindowId, true);
  const { state, windowId, tabs, tabGroups } = ctx;
  let qGroupId = ctx.quarantineGroupId;

  const planIdx = (state.pendingApprovals || []).findIndex((p) => p.planId === planId);
  if (planIdx === -1) {
    throw new Error('该审批单已处理或不存在');
  }
  const plan = state.pendingApprovals[planIdx];
  const approvedSet = Array.isArray(approvedItemIds)
    ? new Set(approvedItemIds)
    : new Set(plan.items.filter((i) => i.checked !== false).map((i) => i.itemId));

  const selectedItems = plan.items.filter((i) => approvedSet.has(i.itemId));
  state.pendingApprovals.splice(planIdx, 1);

  if (selectedItems.length === 0) {
    const emptyOutcome = {
      approved: false,
      executedCount: 0,
      skippedByUserCount: plan.items.length,
      message: '用户未勾选任何操作项，已跳过执行'
    };
    const resolver = mcpPendingApprovalCallbacks.get(planId);
    if (resolver) {
      mcpPendingApprovalCallbacks.delete(planId);
      resolver(emptyOutcome);
    }
    markStateDirty(300);
    return emptyOutcome;
  }

  const tabById = new Map(tabs.map((t) => [t.id, t]));
  const groupById = new Map(tabGroups.map((g) => [g.id, g]));
  const undoSnapshot = createEmptyUndoSnapshot();

  const unlockIfLeavingQuarantine = (tab) => {
    if (!tab) return;
    if (knownQuarantinedTabIds.has(tab.id) || (qGroupId > -1 && tab.groupId === qGroupId)) {
      knownQuarantinedTabIds.delete(tab.id);
      const unlocked = unlockAndRefreshTab({
        tabId: tab.id,
        tabUrl: tab.url,
        tabTimestamps: state.tabTimestamps,
        urlTimestampCache: state.urlTimestampCache,
        reviewLockSet,
        now: Date.now()
      });
      state.tabTimestamps = unlocked.tabTimestamps;
      state.urlTimestampCache = unlocked.urlTimestampCache;
    }
  };

  let executedCount = 0;
  bulkMutationDepth += 1;

  try {
    // 0A. 处理 protect_tabs_forever (📌 原地单页持久免清理锁：不建组，若原在待清理组自动移出！)
    const ungroupFromProtectIds = [];
    for (const item of selectedItems) {
      if (item.opType !== 'protect_tabs_forever') continue;
      const t = tabById.get(item.payload.tabId);
      if (!t) continue;
      const norm = getParsedUrlBundle(t.url || '').normStripped;
      if (!norm) continue;

      const prevEntry = state.protectedUrls?.[norm] ? { ...state.protectedUrls[norm] } : null;
      undoSnapshot.protectionChanges.push({ normUrl: norm, prevEntry });

      if (item.payload.protect !== false) {
        state.protectedUrls[norm] = {
          url: t.url,
          title: t.title || t.url,
          addedAt: Date.now()
        };
        if (qGroupId > -1 && t.groupId === qGroupId) {
          captureTabMoveForUndo(undoSnapshot, t, groupById);
          unlockIfLeavingQuarantine(t);
          ungroupFromProtectIds.push(t.id);
        }
      } else {
        delete state.protectedUrls[norm];
      }
      executedCount += 1;
    }
    if (ungroupFromProtectIds.length > 0) {
      await chrome.tabs.ungroup(ungroupFromProtectIds).catch(() => {});
    }

    // 0B. 处理 pin_or_unpin_tabs (浏览器原生固定到最左侧小图标)
    for (const item of selectedItems) {
      if (item.opType !== 'pin_or_unpin_tabs') continue;
      const t = tabById.get(item.payload.tabId);
      if (!t) continue;
      const wantPin = item.payload.pinned !== false;
      undoSnapshot.pinChanges.push({ tabId: t.id, url: t.url, prevPinned: Boolean(t.pinned) });
      if (wantPin) unlockIfLeavingQuarantine(t);
      await chrome.tabs.update(t.id, { pinned: wantPin }).catch(() => {});
      executedCount += 1;
    }

    // 1. 按 batchKey 批量处理 create_or_move_to_group
    const groupBatches = new Map();
    for (const item of selectedItems) {
      if (item.opType !== 'create_or_move_to_group') continue;
      const p = item.payload;
      if (!tabById.has(p.tabId)) continue;
      if (!groupBatches.has(p.batchKey)) {
        groupBatches.set(p.batchKey, { meta: p, tabIds: [] });
      }
      groupBatches.get(p.batchKey).tabIds.push(p.tabId);
    }

    for (const { meta, tabIds } of groupBatches.values()) {
      for (const tid of tabIds) {
        const t = tabById.get(tid);
        captureTabMoveForUndo(undoSnapshot, t, groupById);
        unlockIfLeavingQuarantine(t);
      }

      if (!meta.forceCreateNewGroup && typeof meta.targetGroupId === 'number' && groupById.has(meta.targetGroupId)) {
        await chrome.tabs.group({ groupId: meta.targetGroupId, tabIds });
      } else {
        const gid = await chrome.tabs.group({
          createProperties: { windowId },
          tabIds
        });
        const hasActive = tabIds.some((id) => tabById.get(id)?.active);
        await chrome.tabGroups.update(gid, {
          title: String(meta.targetGroupTitle || 'AI 分组').slice(0, 20),
          color: meta.color || 'orange',
          collapsed: hasActive ? false : Boolean(meta.collapsed)
        });
      }
      executedCount += tabIds.length;
    }

    // 2. 批量处理 ungroup_tabs
    const ungroupIds = selectedItems
      .filter((i) => i.opType === 'ungroup_tabs' && tabById.has(i.payload.tabId))
      .map((i) => i.payload.tabId);
    if (ungroupIds.length > 0) {
      for (const tid of ungroupIds) {
        const t = tabById.get(tid);
        captureTabMoveForUndo(undoSnapshot, t, groupById);
        unlockIfLeavingQuarantine(t);
      }
      await chrome.tabs.ungroup(ungroupIds).catch(() => {});
      executedCount += ungroupIds.length;
    }

    // 3. 处理 update_tab_group
    for (const item of selectedItems) {
      if (item.opType !== 'update_tab_group') continue;
      const p = item.payload;
      const patch = {};
      if (p.newTitle !== undefined) patch.title = String(p.newTitle).slice(0, 22);
      if (p.color !== undefined) patch.color = p.color;
      if (typeof p.collapsed === 'boolean') patch.collapsed = p.collapsed;
      await chrome.tabGroups.update(p.groupId, patch).catch(() => {});
      executedCount += 1;
    }

    // 4. 处理 move_to_quarantine
    const toQuarantineIds = selectedItems
      .filter((i) => i.opType === 'move_to_quarantine' && tabById.has(i.payload.tabId))
      .map((i) => i.payload.tabId);
    if (toQuarantineIds.length > 0) {
      for (const tid of toQuarantineIds) captureTabMoveForUndo(undoSnapshot, tabById.get(tid), groupById);
      if (qGroupId > -1) {
        await chrome.tabs.group({ groupId: qGroupId, tabIds: toQuarantineIds });
      } else {
        qGroupId = await chrome.tabs.group({ createProperties: { windowId }, tabIds: toQuarantineIds });
        state.quarantineGroupMap[windowId] = qGroupId;
      }
      for (const tid of toQuarantineIds) knownQuarantinedTabIds.add(tid);
      if (shouldDiscardOnQuarantine(state.settings)) {
        await discardTabsToDiskWithSnapshot(
          toQuarantineIds.map((id) => tabById.get(id)).filter(Boolean),
          state
        );
      }
      executedCount += toQuarantineIds.length;
    }

    // 5. 处理 set_tabs_memory_state
    const toDiscardTabs = [];
    const toReloadIds = [];
    for (const item of selectedItems) {
      if (item.opType !== 'set_tabs_memory_state') continue;
      const t = tabById.get(item.payload.tabId);
      if (!t) continue;
      if (item.payload.mode === 'discard-to-disk') toDiscardTabs.push(t);
      else toReloadIds.push(t.id);
    }
    if (toDiscardTabs.length > 0) {
      await discardTabsToDiskWithSnapshot(toDiscardTabs, state);
      executedCount += toDiscardTabs.length;
    }
    if (toReloadIds.length > 0) {
      await Promise.allSettled(toReloadIds.map((id) => chrome.tabs.reload(id).catch(() => {})));
      executedCount += toReloadIds.length;
    }

    // 6. 处理 stash_tabs
    const stashCloseIds = [];
    for (const item of selectedItems) {
      if (item.opType !== 'stash_tabs') continue;
      const t = tabById.get(item.payload.tabId);
      if (!t) continue;
      const meta = ctx.idleMetasByTabId[t.id];
      const rec = buildStashRecord(t, meta, item.payload.tag || '');
      state.stashItems.unshift(rec);
      undoSnapshot.addedStashIds.push(rec.id);
      if (item.payload.closeAfterStash !== false) {
        captureTabCloseForUndo(undoSnapshot, t, groupById, qGroupId);
        stashCloseIds.push(t.id);
      }
      executedCount += 1;
    }

    // 7. 处理 close_tabs
    const directCloseIds = [];
    for (const item of selectedItems) {
      if (item.opType !== 'close_tabs') continue;
      const t = tabById.get(item.payload.tabId);
      if (!t) continue;
      captureTabCloseForUndo(undoSnapshot, t, groupById, qGroupId);
      directCloseIds.push(t.id);
      executedCount += 1;
    }

    const allCloseIds = [...new Set([...stashCloseIds, ...directCloseIds])];
    if (allCloseIds.length > 0) {
      for (const id of allCloseIds) {
        reviewLockSet.delete(id);
        knownQuarantinedTabIds.delete(id);
        delete state.tabTimestamps[id];
      }
      await chrome.tabs.remove(allCloseIds).catch(() => {});
    }

    // 8. 处理 open_or_restore_tabs
    const openBatches = new Map();
    for (const item of selectedItems) {
      if (item.opType !== 'open_or_restore_tabs') continue;
      const p = item.payload;
      const created = await chrome.tabs.create({ windowId, url: p.url, active: false }).catch(() => null);
      if (created?.id) {
        undoSnapshot.createdTabIds.push(created.id);
        executedCount += 1;
        if (p.stashId) {
          state.stashItems = state.stashItems.filter((s) => s.id !== p.stashId);
        }
        if (p.targetGroupTitle) {
          if (!openBatches.has(p.batchKey)) {
            openBatches.set(p.batchKey, { title: p.targetGroupTitle, color: p.color, ids: [] });
          }
          openBatches.get(p.batchKey).ids.push(created.id);
        }
      }
    }
    for (const b of openBatches.values()) {
      if (b.ids.length > 0) {
        const gid = await chrome.tabs.group({ createProperties: { windowId }, tabIds: b.ids });
        await chrome.tabGroups.update(gid, { title: b.title.slice(0, 20), color: b.color || 'blue' });
      }
    }

    if (qGroupId > -1) {
      await refreshQuarantineGroupAppearance(windowId, qGroupId, state);
    }
  } finally {
    bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
    invalidateWindowSnapshot(windowId);
  }

  const ledgerEntry = pushOperationLedgerEntry(state, {
    category: plan.source === 'external-mcp' ? 'mcp' : 'ai',
    actionTitle: plan.userPrompt || plan.summaryText,
    itemCount: executedCount,
    snapshot: undoSnapshot
  });

  state.aiHistoryLogs.unshift({
    id: `hist_${Date.now()}`,
    opId: ledgerEntry?.opId || null,
    timestamp: Date.now(),
    source: plan.source,
    prompt: plan.userPrompt || '(MCP 工具调用)',
    status: 'approved',
    summary: `✅ **已批准执行 ${executedCount} 项操作**${plan.items.length > selectedItems.length ? `（手动跳过了 ${plan.items.length - selectedItems.length} 项）` : ''}`
  });
  state.aiHistoryLogs = state.aiHistoryLogs.slice(0, 25);

  persistReviewSessionAsync();
  markStateDirty(200);

  const outcome = {
    approved: true,
    executedCount,
    skippedByUserCount: plan.items.length - selectedItems.length,
    opId: ledgerEntry?.opId || null,
    summary: `用户已审批通过并成功执行 ${executedCount} 项操作`
  };
  const resolver = mcpPendingApprovalCallbacks.get(planId);
  if (resolver) {
    mcpPendingApprovalCallbacks.delete(planId);
    resolver(outcome);
  }

  return outcome;
}

/**
 * 按 opId 独立撤销 7 天历史账本中的任意一次操作（支持乱序单条撤销与跨重启 URL 匹配恢复！）
 */
export async function undoOperationById(opId, requestedWindowId) {
  const state = await ensureHydrated();
  const entry = (state.operationLedger || []).find((o) => o.opId === opId);
  if (!entry) {
    throw new Error('未找到该条操作记录（可能已超过保留天数被清理）');
  }
  if (entry.undone) {
    throw new Error('该次操作已经撤销过了');
  }

  const snap = entry.snapshot || {};
  const windowId = await resolveCurrentWindowId(requestedWindowId);
  const { tabs, groups } = await getWindowSnapshot(windowId, true);
  const tabById = new Map(tabs.map((t) => [t.id, t]));
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const groupByTitle = new Map(groups.map((g) => [(g.title || '').trim().toLowerCase(), g]));
  let qGroupId = findWindowQuarantineGroupId(windowId, groups, state);

  const findLiveTabId = (savedTabId, savedUrl) => {
    if (typeof savedTabId === 'number' && tabById.has(savedTabId)) return savedTabId;
    if (savedUrl) {
      const targetNorm = getParsedUrlBundle(savedUrl).normStripped;
      const byUrl = tabs.find((t) => getParsedUrlBundle(t.url || '').normStripped === targetNorm);
      if (byUrl) return byUrl.id;
    }
    return null;
  };

  const resolveTargetGroup = (prevGid, prevTitle, wasInQuarantine = false) => {
    if (wasInQuarantine && qGroupId > -1) return qGroupId;
    if (prevGid === -1) return -1;
    if (groupById.has(prevGid)) return prevGid;
    const lower = String(prevTitle || '').trim().toLowerCase();
    if (lower && groupByTitle.has(lower)) return groupByTitle.get(lower).id;
    return null;
  };

  bulkMutationDepth += 1;
  try {
    // 1. 恢复📌单页持久免清理状态
    for (const pc of snap.protectionChanges || []) {
      if (!pc.normUrl) continue;
      if (pc.prevEntry) {
        state.protectedUrls[pc.normUrl] = pc.prevEntry;
      } else {
        delete state.protectedUrls[pc.normUrl];
      }
    }

    // 2. 恢复浏览器原生 Pin 固定状态
    for (const pinC of snap.pinChanges || []) {
      const liveId = findLiveTabId(pinC.tabId, pinC.url);
      if (liveId !== null) {
        await chrome.tabs.update(liveId, { pinned: Boolean(pinC.prevPinned) }).catch(() => {});
      }
    }

    // 3. 重新打开被关闭的标签页并放回原组
    const reopenToCreateGroups = new Map();
    for (const closed of snap.closedTabsToReopen || []) {
      const created = await chrome.tabs
        .create({ windowId, url: closed.url, active: false, pinned: Boolean(closed.pinned) })
        .catch(() => null);
      if (!created?.id) continue;

      if (closed.wasInQuarantine) {
        if (qGroupId > -1) {
          await chrome.tabs.group({ groupId: qGroupId, tabIds: [created.id] }).catch(() => {});
        } else {
          qGroupId = await chrome.tabs.group({ createProperties: { windowId }, tabIds: [created.id] });
          state.quarantineGroupMap[windowId] = qGroupId;
        }
        knownQuarantinedTabIds.add(created.id);
      } else if (closed.prevGroupId > -1) {
        const targetGid = resolveTargetGroup(closed.prevGroupId, closed.prevGroupTitle, false);
        if (typeof targetGid === 'number' && targetGid > -1) {
          await chrome.tabs.group({ groupId: targetGid, tabIds: [created.id] }).catch(() => {});
        } else if (closed.prevGroupTitle) {
          const key = closed.prevGroupTitle.toLowerCase();
          if (!reopenToCreateGroups.has(key)) {
            reopenToCreateGroups.set(key, { title: closed.prevGroupTitle, color: closed.prevGroupColor, ids: [] });
          }
          reopenToCreateGroups.get(key).ids.push(created.id);
        }
      }
    }
    for (const gInfo of reopenToCreateGroups.values()) {
      if (gInfo.ids.length > 0) {
        const newGid = await chrome.tabs.group({ createProperties: { windowId }, tabIds: gInfo.ids });
        await chrome.tabGroups.update(newGid, { title: gInfo.title, color: gInfo.color || 'grey' }).catch(() => {});
      }
    }

    // 4. 将被跨组挪动的存活标签移回原位
    for (const moved of snap.movedTabs || []) {
      const liveId = findLiveTabId(moved.tabId, moved.url);
      if (liveId === null) continue;
      if (moved.wasInQuarantine) {
        if (qGroupId > -1) {
          await chrome.tabs.group({ groupId: qGroupId, tabIds: [liveId] }).catch(() => {});
        } else {
          qGroupId = await chrome.tabs.group({ createProperties: { windowId }, tabIds: [liveId] });
          state.quarantineGroupMap[windowId] = qGroupId;
        }
        knownQuarantinedTabIds.add(liveId);
      } else if (moved.prevGroupId === -1) {
        await chrome.tabs.ungroup(liveId).catch(() => {});
      } else {
        const targetGid = resolveTargetGroup(moved.prevGroupId, moved.prevGroupTitle, false);
        if (typeof targetGid === 'number' && targetGid > -1) {
          await chrome.tabs.group({ groupId: targetGid, tabIds: [liveId] }).catch(() => {});
        } else if (moved.prevGroupTitle) {
          const recreated = await chrome.tabs.group({ createProperties: { windowId }, tabIds: [liveId] });
          await chrome.tabGroups.update(recreated, { title: moved.prevGroupTitle, color: moved.prevGroupColor || 'grey' });
        }
      }
    }

    // 5. 关闭该次操作新创建的标签 & 移除新添的暂存条目
    const createdAlive = (snap.createdTabIds || []).filter((id) => tabById.has(id));
    if (createdAlive.length > 0) {
      await chrome.tabs.remove(createdAlive).catch(() => {});
    }
    if (snap.addedStashIds?.length > 0) {
      const rmSet = new Set(snap.addedStashIds);
      state.stashItems = (state.stashItems || []).filter((s) => !rmSet.has(s.id));
    }

    if (qGroupId > -1) {
      await refreshQuarantineGroupAppearance(windowId, qGroupId, state);
    }
  } finally {
    bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
    invalidateWindowSnapshot(windowId);
  }

  entry.undone = true;
  entry.undoneAt = Date.now();
  markStateDirty(200);
  return entry;
}

/* ==================== 本地 MCP Server WebSocket 桥接客户端 ==================== */

async function probeLocalMcpHealth(port) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    const resp = await fetch(`http://127.0.0.1:${port}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!resp.ok) return false;
    const data = await resp.json().catch(() => null);
    return Boolean(data?.ok);
  } catch {
    return false;
  }
}

async function ensureMcpBridgeConnection({ manual = false } = {}) {
  if (!appState?.settings?.aiConfig?.enableLocalMcpBridge) {
    if (mcpSocket) {
      try { mcpSocket.close(); } catch { /* ignore */ }
      mcpSocket = null;
      mcpConnected = false;
    }
    if (chrome?.alarms?.clear) {
      chrome.alarms.clear(MCP_HEARTBEAT_ALARM).catch(() => {});
    }
    return { connected: false, reason: 'disabled' };
  }

  if (typeof WebSocket === 'undefined') {
    return { connected: false, reason: 'unsupported' };
  }
  if (mcpSocket && mcpSocket.readyState === WebSocket.OPEN) {
    return { connected: true, reason: 'already_open' };
  }
  if (mcpConnectAttemptInFlight) {
    return { connected: mcpConnected, reason: 'connecting' };
  }
  if (mcpOfflineCircuitTripped && !manual) {
    return { connected: false, reason: 'offline_paused' };
  }

  mcpConnectAttemptInFlight = true;
  const port = Number(appState.settings.aiConfig.mcpBridgePort) || 17321;

  const healthy = await probeLocalMcpHealth(port);
  if (!healthy) {
    mcpConnectAttemptInFlight = false;
    mcpConnected = false;
    mcpOfflineCircuitTripped = true;
    if (chrome?.alarms?.clear) {
      chrome.alarms.clear(MCP_HEARTBEAT_ALARM).catch(() => {});
    }
    return { connected: false, reason: 'server_not_running' };
  }

  mcpOfflineCircuitTripped = false;
  chrome.alarms.create(MCP_HEARTBEAT_ALARM, { delayInMinutes: 0.5, periodInMinutes: 0.5 });

  return new Promise((resolve) => {
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      mcpSocket = ws;

      ws.onopen = () => {
        mcpConnectAttemptInFlight = false;
        mcpConnected = true;
        broadcastUiRefresh('mcp_connected');
        resolve({ connected: true, reason: 'connected' });
      };

      ws.onmessage = async (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg?.type !== 'MCP_TOOL_CALL' || !msg.requestId) return;

        const sendWsReply = (payload) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ requestId: msg.requestId, ...payload }));
          }
        };

        try {
          const ctx = await buildWindowContext(undefined, true);
          if (isReadOnlyTool(msg.toolName)) {
            const result = executeReadOnlyToolLocally(msg.toolName, msg.args || {}, {
              enrichedTabs: ctx.enrichedTabs,
              tabGroups: ctx.tabGroups,
              quarantineGroupId: ctx.quarantineGroupId,
              stashItems: ctx.state.stashItems
            });
            sendWsReply({ ok: true, result });
          } else {
            const mcpLang = getActiveLang(ctx.state);
            const plan = compileApprovalPlanFromToolCalls({
              toolCalls: [{ name: msg.toolName, args: msg.args || {} }],
              summaryText:
                msg.args?.reason ||
                (mcpLang === 'en'
                  ? `External MCP AI requested \`${msg.toolName}\``
                  : `外部 MCP AI 请求执行 \`${msg.toolName}\``),
              userPrompt: `[MCP] ${msg.toolName}`,
              source: 'external-mcp',
              enrichedTabs: ctx.enrichedTabs,
              tabGroups: ctx.tabGroups,
              stashItems: ctx.state.stashItems,
              quarantineGroupId: ctx.quarantineGroupId,
              lang: mcpLang
            });

            if (plan.items.length === 0) {
              sendWsReply({
                ok: true,
                result: { approved: true, executedCount: 0, message: '未匹配到符合条件的目标标签页' }
              });
              return;
            }

            ctx.state.pendingApprovals.unshift(plan);
            mcpPendingApprovalCallbacks.set(plan.planId, (outcome) => {
              sendWsReply({ ok: true, result: outcome });
            });

            markStateDirty(200);
            await updateActionBadge(ctx.windowId);
            broadcastUiRefresh('mcp_approval_requested');
          }
        } catch (err) {
          sendWsReply({ ok: false, error: err.message || String(err) });
        }
      };

      ws.onclose = () => {
        mcpConnectAttemptInFlight = false;
        const wasConnected = mcpConnected;
        mcpConnected = false;
        mcpSocket = null;
        mcpOfflineCircuitTripped = true;
        if (chrome?.alarms?.clear) {
          chrome.alarms.clear(MCP_HEARTBEAT_ALARM).catch(() => {});
        }
        if (wasConnected) broadcastUiRefresh('mcp_disconnected');
        resolve({ connected: false, reason: 'closed' });
      };

      ws.onerror = () => {
        mcpConnectAttemptInFlight = false;
        mcpOfflineCircuitTripped = true;
        resolve({ connected: false, reason: 'ws_error' });
      };
    } catch {
      mcpConnectAttemptInFlight = false;
      resolve({ connected: false, reason: 'exception' });
    }
  });
}

/* ==================== Chrome / Edge 生命周期事件绑定 ==================== */

async function configureSidePanelBehavior() {
  if (chrome?.sidePanel?.setPanelBehavior) {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

function setupPeriodicAlarms() {
  chrome.alarms.create(SWEEP_ALARM_NAME, {
    delayInMinutes: 1,
    periodInMinutes: 3
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  await configureSidePanelBehavior();
  setupPeriodicAlarms();
  await ensureHydrated();
  await updateActionBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await configureSidePanelBehavior();
  setupPeriodicAlarms();
  await ensureHydrated();
  await updateActionBadge();
});

configureSidePanelBehavior();

if (chrome?.runtime?.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port?.name !== 'tabpulse-sidepanel') return;
    sidePanelPorts.set(port, { windowId: null, activePane: 'review', viewMode: 'category' });

    port.onMessage.addListener((msg) => {
      if (msg?.type === 'SIDEPANEL_STATE') {
        const prev = sidePanelPorts.get(port) || {};
        const nextSess = {
          windowId: typeof msg.windowId === 'number' ? msg.windowId : prev.windowId,
          activePane: msg.activePane || 'review',
          viewMode: msg.viewMode || 'category'
        };
        sidePanelPorts.set(port, nextSess);
        syncWebpageReviewHudForWindow(nextSess.windowId);
      }
    });

    port.onDisconnect.addListener(() => {
      const closedSess = sidePanelPorts.get(port);
      sidePanelPorts.delete(port);
      if (closedSess?.windowId) {
        syncWebpageReviewHudForWindow(closedSess.windowId);
      } else {
        chrome.tabs
          .query({ active: true, lastFocusedWindow: true })
          .then((tabs) => {
            if (tabs[0]?.id) {
              chrome.tabs
                .sendMessage(tabs[0].id, { type: 'TABPULSE_REVIEW_HUD_SYNC', hudState: { active: false } })
                .catch(() => {});
            }
          })
          .catch(() => {});
      }
    });
  });
}

if (chrome?.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command, activeTab) => {
    if (command === 'quick-search-tabs') {
      pendingQuickSearchFocus = true;
      // 必须在用户手势同步栈内直接调用 sidePanel.open 以兼容 Chrome 116+ 严格手势校验
      if (typeof activeTab?.windowId === 'number' && chrome.sidePanel?.open) {
        chrome.sidePanel.open({ windowId: activeTab.windowId }).catch(() => {});
      } else if (chrome.sidePanel?.open) {
        chrome.windows
          .getLastFocused({ windowTypes: ['normal'] })
          .then((w) => {
            if (w?.id) chrome.sidePanel.open({ windowId: w.id }).catch(() => {});
          })
          .catch(() => {});
      }
      setTimeout(() => {
        chrome.runtime.sendMessage({ type: 'TABPULSE_FOCUS_SEARCH' }).catch(() => {});
      }, 90);
      setTimeout(() => {
        chrome.runtime.sendMessage({ type: 'TABPULSE_FOCUS_SEARCH' }).catch(() => {});
      }, 280);
      return;
    }

    if (command === 'sweep-stale-now') {
      sweepWindow(activeTab?.windowId, { manual: true })
        .then(() => broadcastUiRefresh('shortcut_sweep'))
        .catch(() => {});
    }
  });
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === MCP_HEARTBEAT_ALARM) {
    await ensureHydrated();
    if (mcpSocket && typeof WebSocket !== 'undefined' && mcpSocket.readyState === WebSocket.OPEN) {
      try { mcpSocket.send(JSON.stringify({ type: 'PING' })); } catch { /* ignore */ }
    } else {
      chrome.alarms.clear(MCP_HEARTBEAT_ALARM).catch(() => {});
    }
    return;
  }

  if (alarm.name === SWEEP_ALARM_NAME) {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
    for (const w of wins) {
      await sweepWindow(w.id, { manual: false });
    }
    await flushStateNow(true);
    broadcastUiRefresh('periodic_sweep');
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  invalidateWindowSnapshot(windowId);
  const state = await ensureHydrated();
  if (bulkMutationDepth > 0) return;

  const isQuarantined = knownQuarantinedTabIds.has(tabId);
  const existingUrl = state.tabTimestamps[tabId]?.url || '';
  const tabUrl = existingUrl || (await chrome.tabs.get(tabId).then((t) => t?.url || '').catch(() => ''));

  const result = recordTabActivation({
    tabId,
    tabUrl,
    tabTimestamps: state.tabTimestamps,
    urlTimestampCache: state.urlTimestampCache,
    reviewLockSet,
    isQuarantined,
    freezeQuarantineOnInspect: state.settings.freezeQuarantineOnInspect,
    now: Date.now()
  });

  state.tabTimestamps = result.tabTimestamps;
  state.urlTimestampCache = result.urlTimestampCache;
  markStateDirty(1500);
  if (getReviewSessionForWindow(windowId)) {
    syncWebpageReviewHudForWindow(windowId);
  }
  scheduleExternalSync(windowId, 'tab_activated', 45);
});

chrome.tabs.onCreated.addListener(async (tab) => {
  if (typeof tab?.id !== 'number') return;
  invalidateWindowSnapshot(tab.windowId);
  const state = await ensureHydrated();
  const now = Date.now();
  if (!state.tabTimestamps[tab.id]) {
    state.tabTimestamps[tab.id] = {
      lastAccessedAt: now,
      firstSeenAt: now,
      url: tab.url || tab.pendingUrl || ''
    };
    markStateDirty(1500);
  }
  scheduleExternalSync(tab.windowId, 'tab_created', 60);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const hasGroupChange = changeInfo.groupId !== undefined;
  const hasUrlChange = Boolean(changeInfo.url);
  const isComplete = changeInfo.status === 'complete';
  const hasDiscardChange = changeInfo.discarded !== undefined;

  if (!hasGroupChange && !hasUrlChange && !isComplete && !hasDiscardChange) {
    return;
  }

  const winId = tab?.windowId;
  invalidateWindowSnapshot(winId);
  const state = await ensureHydrated();

  if (hasGroupChange) {
    const qGroupId = winId !== undefined ? (state.quarantineGroupMap[winId] ?? -1) : -1;
    if (qGroupId > -1 && changeInfo.groupId === qGroupId) {
      knownQuarantinedTabIds.add(tabId);
    } else if (knownQuarantinedTabIds.has(tabId) && changeInfo.groupId !== qGroupId) {
      knownQuarantinedTabIds.delete(tabId);
      if (bulkMutationDepth === 0) {
        const unlocked = unlockAndRefreshTab({
          tabId,
          tabUrl: tab?.url || state.tabTimestamps[tabId]?.url || '',
          tabTimestamps: state.tabTimestamps,
          urlTimestampCache: state.urlTimestampCache,
          reviewLockSet,
          now: Date.now()
        });
        state.tabTimestamps = unlocked.tabTimestamps;
        state.urlTimestampCache = unlocked.urlTimestampCache;
        const reviewSess = getReviewSessionForWindow(winId);
        // 若用户正在待清理面板审阅，并手动把当前看的标签拖出了待清理组，自动接着切到下一张仍在待清理的标签！
        if (reviewSess && (tab?.active || activeReviewTabId === tabId)) {
          const { orderedQueue } = await getOrderedReviewTabsForWindow(
            winId,
            reviewSess.viewMode || 'category',
            true
          );
          const nextQId = pickNextQuarantineTabId(orderedQueue, [tabId], null);
          if (typeof nextQId === 'number') {
            await lockAndFocusTab(nextQId);
          } else {
            activeReviewTabId = null;
          }
        } else if (activeReviewTabId === tabId) {
          activeReviewTabId = null;
        }
        persistReviewSessionAsync();
        markStateDirty(800);
        if (qGroupId > -1) {
          scheduleQuarantineTitleSync(winId, qGroupId, 120);
        }
      }
    }
  }

  if (bulkMutationDepth > 0) return;

  if (hasUrlChange) {
    const isLocked = reviewLockSet.has(tabId) || knownQuarantinedTabIds.has(tabId);
    const updated = recordTabUrlChange({
      tabId,
      tabUrl: changeInfo.url,
      tabTimestamps: state.tabTimestamps,
      urlTimestampCache: state.urlTimestampCache,
      isActive: Boolean(tab?.active),
      isReviewLocked: isLocked,
      now: Date.now()
    });
    state.tabTimestamps = updated.tabTimestamps;
    state.urlTimestampCache = updated.urlTimestampCache;
    markStateDirty(1500);
  }

  if (
    isComplete &&
    state.settings.autoJoinExistingGroups &&
    tab &&
    (typeof tab.groupId !== 'number' || tab.groupId === -1) &&
    !tab.pinned &&
    !tab.active &&
    !getParsedUrlBundle(tab.url).isInternal
  ) {
    const norm = getParsedUrlBundle(tab.url).normStripped;
    if (!(norm && state.protectedUrls?.[norm])) {
      const { tabs: allTabs, groups } = await getWindowSnapshot(winId);
      const qGroupId = findWindowQuarantineGroupId(winId, groups, state);
      const matches = findExistingGroupMatches({
        ungroupedTabs: [tab],
        tabGroups: groups,
        allTabs,
        domainRules: state.settings.domainRules,
        quarantineGroupId: qGroupId
      });
      if (matches.length > 0) {
        const m = matches[0];
        bulkMutationDepth += 1;
        try {
          await chrome.tabs.group({ groupId: m.targetGroup.id, tabIds: [tab.id] });
          state.recentAutoJoinLogs.unshift({
            id: `join_${Date.now()}_${tab.id}`,
            tabId: tab.id,
            title: tab.title || tab.url,
            url: tab.url,
            groupId: m.targetGroup.id,
            groupTitle: m.targetGroup.title || '现有组',
            reason: m.matchedKey,
            timestamp: Date.now()
          });
          state.recentAutoJoinLogs = state.recentAutoJoinLogs.slice(0, 15);
          markStateDirty(1000);
        } catch {
          // ignore
        } finally {
          bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
          invalidateWindowSnapshot(winId);
        }
      }
    }
  }

  if (isComplete && getReviewSessionForWindow(winId) && tab?.active) {
    syncWebpageReviewHudForWindow(winId);
  }
  scheduleExternalSync(winId, 'tab_updated', 45);
});

chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
  invalidateWindowSnapshot(removeInfo.windowId);
  const state = await ensureHydrated();
  delete state.tabTimestamps[tabId];
  delete state.diskTabSnapshots[tabId];
  const wasQuarantined = knownQuarantinedTabIds.delete(tabId);

  if (reviewLockSet.has(tabId)) {
    reviewLockSet.delete(tabId);
    if (activeReviewTabId === tabId) activeReviewTabId = null;
    persistReviewSessionAsync();
  }
  markStateDirty(1200);

  if (bulkMutationDepth > 0 || removeInfo.isWindowClosing) return;

  if (wasQuarantined) {
    const qGroupId = state.quarantineGroupMap[removeInfo.windowId] ?? -1;
    if (qGroupId > -1) {
      scheduleQuarantineTitleSync(removeInfo.windowId, qGroupId, 120);
    }
  }
  scheduleExternalSync(removeInfo.windowId, 'tab_removed', 45);
});

if (chrome.tabGroups?.onRemoved) {
  chrome.tabGroups.onRemoved.addListener(async (group) => {
    invalidateWindowSnapshot(group.windowId);
    const state = await ensureHydrated();
    for (const [winId, gId] of Object.entries(state.quarantineGroupMap)) {
      if (gId === group.id) {
        delete state.quarantineGroupMap[winId];
      }
    }
    markStateDirty(1000);
    scheduleExternalSync(group.windowId, 'group_removed', 45);
  });
}

/* ==================== 前端 Side Panel & Options RPC 路由 ==================== */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    const type = message?.type;
    if (!type || type === 'TABPULSE_REFRESH') return;

    const state = await ensureHydrated();

    switch (type) {
      case 'GET_WEBPAGE_REVIEW_HUD_STATE': {
        const senderTab = _sender?.tab;
        if (!senderTab?.id) {
          sendResponse({ ok: true, hudState: { active: false } });
          break;
        }
        const prevActiveReview = activeReviewTabId;
        const hudState = await buildHudStateForTab(senderTab.windowId, senderTab.id, null);
        if (hudState.active && prevActiveReview !== senderTab.id) {
          broadcastUiRefresh('webpage_review_focus_synced');
        }
        sendResponse({ ok: true, hudState });
        break;
      }

      case 'WEBPAGE_REVIEW_HOTKEY': {
        const senderTab = _sender?.tab;
        if (!senderTab?.id) {
          sendResponse({ ok: true, hudState: { active: false } });
          break;
        }
        const targetWinId = senderTab.windowId;
        const sess = getReviewSessionForWindow(targetWinId);
        if (!sess) {
          sendResponse({ ok: true, hudState: { active: false } });
          break;
        }

        const { orderedQueue } = await getOrderedReviewTabsForWindow(
          targetWinId,
          sess.viewMode || 'category',
          true
        );
        const curIdx = orderedQueue.findIndex((t) => t.id === senderTab.id);
        // 安全防盲关：仅当当前正显示在用户眼前的网页确实属于待清理队列时，才响应单键操作！
        if (curIdx === -1) {
          sendResponse({ ok: true, hudState: { active: false } });
          break;
        }

        const keyAction = message.keyAction;
        if (keyAction === 'prev' || keyAction === 'next') {
          if (orderedQueue.length > 0) {
            const nextIdx =
              keyAction === 'next'
                ? (curIdx + 1) % orderedQueue.length
                : (curIdx - 1 + orderedQueue.length) % orderedQueue.length;
            const targetItem = orderedQueue[nextIdx];
            bulkMutationDepth += 1;
            try {
              await lockAndFocusTab(targetItem.id);
            } finally {
              bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
              invalidateWindowSnapshot(targetWinId);
            }
            const vm = await buildDashboardViewModel(targetWinId, true);
            const hudState = await syncWebpageReviewHudForWindow(targetWinId, vm);
            broadcastUiRefresh('webpage_hotkey_nav');
            sendResponse({ ok: true, hudState: hudState || { active: false } });
          } else {
            sendResponse({ ok: true, hudState: { active: false } });
          }
          break;
        }

        const actionMap = {
          close: 'close_next',
          stash: 'stash_next',
          keep: 'keep_next'
        };
        const mappedAction = actionMap[keyAction];
        if (!mappedAction) {
          sendResponse({ ok: true });
          break;
        }

        await performSingleReviewDecision({
          windowId: targetWinId,
          tabId: senderTab.id,
          action: mappedAction,
          preferredNextTabId: null,
          activateNextInBrowser: true
        });
        broadcastUiRefresh('webpage_hotkey_decision');
        sendResponse({ ok: true, hudState: { active: false } });
        break;
      }

      case 'OPEN_EXTENSION_DETAILS': {
        const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
        const scheme = ua.includes('Edg/') ? 'edge' : 'chrome';
        const url = `${scheme}://extensions/?id=${chrome.runtime.id}`;
        await chrome.tabs.create({ url, active: true }).catch(() => {});
        sendResponse({ ok: true });
        break;
      }

      case 'GET_DASHBOARD_STATE': {
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'MANUAL_SWEEP_NOW': {
        await sweepWindow(message.windowId, { manual: true });
        const vm = await buildDashboardViewModel(message.windowId, true);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'TOGGLE_TAB_PROTECTION': {
        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const { tabs, groups } = await getWindowSnapshot(targetWinId);
        const tab = tabs.find((t) => t.id === message.tabId);
        if (!tab) throw new Error('未找到目标标签页');
        const norm = getParsedUrlBundle(tab.url || '').normStripped;
        if (!norm || getParsedUrlBundle(tab.url || '').isInternal) {
          throw new Error('浏览器内部空白页无需设置持久保护');
        }

        const qGroupId = findWindowQuarantineGroupId(targetWinId, groups, state);
        const groupById = new Map(groups.map((g) => [g.id, g]));
        const snap = createEmptyUndoSnapshot();
        const prevEntry = state.protectedUrls?.[norm] ? { ...state.protectedUrls[norm] } : null;
        snap.protectionChanges.push({ normUrl: norm, prevEntry });

        let nowProtected = false;
        bulkMutationDepth += 1;
        try {
          if (prevEntry) {
            delete state.protectedUrls[norm];
            nowProtected = false;
          } else {
            state.protectedUrls[norm] = {
              url: tab.url,
              title: tab.title || tab.url,
              addedAt: Date.now()
            };
            nowProtected = true;
            if (qGroupId > -1 && tab.groupId === qGroupId) {
              const sess = getReviewSessionForWindow(targetWinId);
              let nextQId = null;
              if (message.advanceReview || sess || activeReviewTabId === tab.id) {
                const { orderedQueue } = await getOrderedReviewTabsForWindow(
                  targetWinId,
                  sess?.viewMode || 'category',
                  false
                );
                nextQId = pickNextQuarantineTabId(orderedQueue, [tab.id], message.nextTabId ?? null);
              }
              captureTabMoveForUndo(snap, tab, groupById, qGroupId);
              knownQuarantinedTabIds.delete(tab.id);
              const unlocked = unlockAndRefreshTab({
                tabId: tab.id,
                tabUrl: tab.url,
                tabTimestamps: state.tabTimestamps,
                urlTimestampCache: state.urlTimestampCache,
                reviewLockSet,
                now: Date.now()
              });
              state.tabTimestamps = unlocked.tabTimestamps;
              state.urlTimestampCache = unlocked.urlTimestampCache;
              await chrome.tabs.ungroup(tab.id).catch(() => {});
              if (typeof nextQId === 'number') {
                await lockAndFocusTab(nextQId);
              }
              scheduleQuarantineTitleSync(targetWinId, qGroupId, 80);
            }
          }
        } finally {
          bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
          invalidateWindowSnapshot(targetWinId);
        }

        pushOperationLedgerEntry(state, {
          category: 'manual',
          actionTitle: `${nowProtected ? '📌 设为持久免清理' : '解除持久免清理'}：${tab.title || tab.url}`,
          itemCount: 1,
          snapshot: snap
        });
        markStateDirty(300);
        const vm = await buildDashboardViewModel(targetWinId, true);
        await syncWebpageReviewHudForWindow(targetWinId, vm);
        sendResponse({ ok: true, nowProtected, data: vm });
        break;
      }

      case 'SET_QUARANTINE_MEMORY_MODE': {
        const nextMode = message.mode === 'discard-to-disk' ? 'discard-to-disk' : 'keep-in-memory';
        state.settings = mergeSettings({
          ...state.settings,
          quarantineMemoryMode: nextMode
        });

        const targetWinId = await resolveCurrentWindowId(message.windowId);
        if (nextMode === 'discard-to-disk' && message.applyNow !== false) {
          const { tabs, groups } = await getWindowSnapshot(targetWinId, true);
          const qGroupId = findWindowQuarantineGroupId(targetWinId, groups, state);
          if (qGroupId > -1) {
            const qTabs = tabs.filter((t) => t.groupId === qGroupId);
            bulkMutationDepth += 1;
            try {
              await discardTabsToDiskWithSnapshot(qTabs, state);
            } finally {
              bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
              invalidateWindowSnapshot(targetWinId);
            }
          }
        }
        markStateDirty(200);
        const vm = await buildDashboardViewModel(targetWinId, true);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'FLUSH_QUARANTINE_TO_DISK_NOW': {
        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const { tabs, groups } = await getWindowSnapshot(targetWinId, true);
        const qGroupId = findWindowQuarantineGroupId(targetWinId, groups, state);
        let flushedCount = 0;
        if (qGroupId > -1) {
          const qTabs = tabs.filter((t) => t.groupId === qGroupId);
          bulkMutationDepth += 1;
          try {
            flushedCount = await discardTabsToDiskWithSnapshot(qTabs, state);
          } finally {
            bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
            invalidateWindowSnapshot(targetWinId);
          }
          markStateDirty(300);
        }
        const vm = await buildDashboardViewModel(targetWinId, true);
        sendResponse({ ok: true, flushedCount, data: vm });
        break;
      }

      case 'START_FOCUS_REVIEW': {
        const vmBefore = await buildDashboardViewModel(message.windowId, false);
        const firstTab = vmBefore.reviewQueue[0];
        if (firstTab) {
          bulkMutationDepth += 1;
          try {
            await lockAndFocusTab(firstTab.id);
          } finally {
            bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
            invalidateWindowSnapshot(vmBefore.windowId);
          }
        }
        const vmAfter = await buildDashboardViewModel(vmBefore.windowId, true);
        sendResponse({ ok: true, data: vmAfter });
        break;
      }

      case 'INSPECT_REVIEW_TAB': {
        const { tabId, lockTime = true, activateBrowserTab = true, windowId } = message;
        if (typeof tabId === 'number') {
          if (!activateBrowserTab) {
            if (lockTime) reviewLockSet.add(tabId);
            activeReviewTabId = tabId;
            persistReviewSessionAsync();
          } else {
            bulkMutationDepth += 1;
            try {
              if (lockTime) {
                await lockAndFocusTab(tabId);
              } else {
                await chrome.tabs.update(tabId, { active: true }).catch(() => {});
              }
            } finally {
              bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
              invalidateWindowSnapshot(windowId);
            }
          }
        }
        const vm = await buildDashboardViewModel(windowId, activateBrowserTab);
        if (activateBrowserTab) {
          await syncWebpageReviewHudForWindow(vm.windowId, vm);
        }
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'REVIEW_ACTION': {
        const { action, tabId, nextTabId, activateNextInBrowser = true, windowId } = message;
        const vm = await performSingleReviewDecision({
          windowId,
          tabId,
          action,
          preferredNextTabId: nextTabId,
          activateNextInBrowser
        });
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'BATCH_CLOSE_TABS': {
        const ids = (Array.isArray(message.tabIds) ? message.tabIds : []).filter((id) => typeof id === 'number');
        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const { tabs: snapTabs, groups: snapGroups } = await getWindowSnapshot(targetWinId);
        const tabById = new Map(snapTabs.map((t) => [t.id, t]));
        const groupById = new Map(snapGroups.map((g) => [g.id, g]));
        const qGroupId = findWindowQuarantineGroupId(targetWinId, snapGroups, state);
        const undoSnap = createEmptyUndoSnapshot();

        let firstTitle = '';
        for (const id of ids) {
          const t = tabById.get(id);
          if (t) {
            if (!firstTitle) firstTitle = t.title || t.url;
            captureTabCloseForUndo(undoSnap, t, groupById, qGroupId);
          }
        }

        bulkMutationDepth += 1;
        try {
          for (const id of ids) {
            reviewLockSet.delete(id);
            knownQuarantinedTabIds.delete(id);
            delete state.tabTimestamps[id];
            delete state.diskTabSnapshots[id];
          }
          if (ids.length > 0) {
            await chrome.tabs.remove(ids).catch(() => {});
          }
        } finally {
          bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
          invalidateWindowSnapshot(targetWinId);
        }

        if (ids.length > 0) {
          pushOperationLedgerEntry(state, {
            category: 'manual',
            actionTitle: ids.length === 1 ? `手动关闭：${firstTitle}` : `批量关闭 ${ids.length} 个标签（含 ${firstTitle}）`,
            itemCount: ids.length,
            snapshot: undoSnap
          });
        }

        persistReviewSessionAsync();
        markStateDirty(500);
        if (qGroupId > -1) {
          scheduleQuarantineTitleSync(targetWinId, qGroupId, 80);
        }
        const vm = await buildDashboardViewModel(targetWinId, true);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'BATCH_STASH_TABS': {
        const ids = (Array.isArray(message.tabIds) ? message.tabIds : []).filter((id) => typeof id === 'number');
        const closeAfter = message.closeAfter !== false;
        const customTag = String(message.customTag || '').trim();
        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const { tabs: snapTabs, groups: snapGroups } = await getWindowSnapshot(targetWinId);
        const tabById = new Map(snapTabs.map((t) => [t.id, t]));
        const groupById = new Map(snapGroups.map((g) => [g.id, g]));
        const qGroupId = findWindowQuarantineGroupId(targetWinId, snapGroups, state);
        const undoSnap = createEmptyUndoSnapshot();

        const validToRemove = [];
        const now = Date.now();
        let firstTitle = '';
        for (const id of ids) {
          const tab = tabById.get(id);
          if (!tab) continue;
          if (!firstTitle) firstTitle = tab.title || tab.url;
          if (!getParsedUrlBundle(tab.url).isInternal) {
            const meta = computeIdleMeta({
              tab,
              record: state.tabTimestamps[tab.id],
              settings: state.settings,
              quarantineGroupId: qGroupId,
              reviewLockSet,
              protectedUrls: state.protectedUrls,
              now
            });
            const rec = buildStashRecord(tab, meta, customTag);
            state.stashItems.unshift(rec);
            undoSnap.addedStashIds.push(rec.id);
          }
          if (closeAfter) {
            captureTabCloseForUndo(undoSnap, tab, groupById, qGroupId);
            reviewLockSet.delete(id);
            knownQuarantinedTabIds.delete(id);
            delete state.tabTimestamps[id];
            delete state.diskTabSnapshots[id];
            validToRemove.push(id);
          }
        }

        if (validToRemove.length > 0) {
          bulkMutationDepth += 1;
          try {
            await chrome.tabs.remove(validToRemove).catch(() => {});
          } finally {
            bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
            invalidateWindowSnapshot(targetWinId);
          }
        }

        if (ids.length > 0) {
          pushOperationLedgerEntry(state, {
            category: 'manual',
            actionTitle: ids.length === 1 ? `暂存并关闭：${firstTitle}` : `批量暂存 ${ids.length} 个标签`,
            itemCount: ids.length,
            snapshot: undoSnap
          });
        }

        persistReviewSessionAsync();
        markStateDirty(150);
        if (qGroupId > -1) {
          scheduleQuarantineTitleSync(targetWinId, qGroupId, 80);
        }
        const vm = await buildDashboardViewModel(targetWinId, true);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'BATCH_KEEP_TABS': {
        const ids = (Array.isArray(message.tabIds) ? message.tabIds : []).filter((id) => typeof id === 'number');
        const categoryTitle = String(message.categoryTitle || '').trim();
        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const { tabs: snapTabs, groups: snapGroups } = await getWindowSnapshot(targetWinId);
        const tabById = new Map(snapTabs.map((t) => [t.id, t]));
        const groupById = new Map(snapGroups.map((g) => [g.id, g]));
        const qGroupId = findWindowQuarantineGroupId(targetWinId, snapGroups, state);
        const undoSnap = createEmptyUndoSnapshot();

        const cleanIds = ids.filter((id) => tabById.has(id));
        const inQuarantineIds = [];
        const now = Date.now();

        for (const id of cleanIds) {
          const tab = tabById.get(id);
          captureTabMoveForUndo(undoSnap, tab, groupById, qGroupId);
          knownQuarantinedTabIds.delete(id);
          if (qGroupId > -1 && tab.groupId === qGroupId) {
            inQuarantineIds.push(id);
          }
          const unlocked = unlockAndRefreshTab({
            tabId: id,
            tabUrl: tab.url,
            tabTimestamps: state.tabTimestamps,
            urlTimestampCache: state.urlTimestampCache,
            reviewLockSet,
            now
          });
          state.tabTimestamps = unlocked.tabTimestamps;
          state.urlTimestampCache = unlocked.urlTimestampCache;
        }

        if (inQuarantineIds.length > 0) {
          bulkMutationDepth += 1;
          try {
            await chrome.tabs.ungroup(inQuarantineIds).catch(() => {});
          } finally {
            bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
            invalidateWindowSnapshot(targetWinId);
          }
        }

        if (cleanIds.length > 0) {
          state.quarantineAiClustersCache = (state.quarantineAiClustersCache || []).filter(
            (c) => !c.tabIds?.some((id) => cleanIds.includes(id))
          );
          pushOperationLedgerEntry(state, {
            category: 'manual',
            actionTitle: categoryTitle
              ? `整类保留移出 [${categoryTitle}] (${cleanIds.length} 页)`
              : `批量保留移出待清理 (${cleanIds.length} 页)`,
            itemCount: cleanIds.length,
            snapshot: undoSnap
          });
          persistReviewSessionAsync();
          markStateDirty(300);
          if (qGroupId > -1) {
            scheduleQuarantineTitleSync(targetWinId, qGroupId, 80);
          }
        }

        const vm = await buildDashboardViewModel(targetWinId, true);
        sendResponse({ ok: true, keptCount: cleanIds.length, data: vm });
        break;
      }

      case 'APPLY_CLUSTER_GROUP': {
        const { tabIds = [], title = '智能分组', color = 'blue', existingGroupId = null, windowId } = message;
        const targetWinId = await resolveCurrentWindowId(windowId);
        const { tabs: snapTabs, groups: snapGroups } = await getWindowSnapshot(targetWinId);
        const tabById = new Map(snapTabs.map((t) => [t.id, t]));
        const groupById = new Map(snapGroups.map((g) => [g.id, g]));
        const qGroupId = findWindowQuarantineGroupId(targetWinId, snapGroups, state);
        const undoSnap = createEmptyUndoSnapshot();

        const cleanIds = tabIds.filter((id) => typeof id === 'number' && tabById.has(id));
        let touchedQuarantine = false;
        if (cleanIds.length > 0) {
          const now = Date.now();
          for (const id of cleanIds) {
            const tab = tabById.get(id);
            captureTabMoveForUndo(undoSnap, tab, groupById, qGroupId);
            if (knownQuarantinedTabIds.has(id) || (qGroupId > -1 && tab.groupId === qGroupId)) {
              touchedQuarantine = true;
              knownQuarantinedTabIds.delete(id);
              const unlocked = unlockAndRefreshTab({
                tabId: id,
                tabUrl: tab.url,
                tabTimestamps: state.tabTimestamps,
                urlTimestampCache: state.urlTimestampCache,
                reviewLockSet,
                now
              });
              state.tabTimestamps = unlocked.tabTimestamps;
              state.urlTimestampCache = unlocked.urlTimestampCache;
            }
          }
          bulkMutationDepth += 1;
          try {
            if (typeof existingGroupId === 'number' && existingGroupId > -1) {
              await chrome.tabs.group({ groupId: existingGroupId, tabIds: cleanIds });
            } else {
              const gid = await chrome.tabs.group({
                createProperties: { windowId: targetWinId },
                tabIds: cleanIds
              });
              await chrome.tabGroups.update(gid, {
                title: String(title).slice(0, 18),
                color
              });
            }
            state.aiClustersCache = (state.aiClustersCache || []).filter(
              (c) => !c.tabIds?.some((id) => cleanIds.includes(id))
            );
            state.quarantineAiClustersCache = (state.quarantineAiClustersCache || []).filter(
              (c) => !c.tabIds?.some((id) => cleanIds.includes(id))
            );
            pushOperationLedgerEntry(state, {
              category: 'manual',
              actionTitle: `归组整理 [${title}] (${cleanIds.length} 页)`,
              itemCount: cleanIds.length,
              snapshot: undoSnap
            });
            persistReviewSessionAsync();
            markStateDirty(500);
            if (touchedQuarantine && qGroupId > -1) {
              scheduleQuarantineTitleSync(targetWinId, qGroupId, 80);
            }
          } finally {
            bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
            invalidateWindowSnapshot(targetWinId);
          }
        }
        const vm = await buildDashboardViewModel(targetWinId, true);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'REORDER_QUARANTINE_TABS': {
        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const reorderRes = await reorderQuarantineTabsByCategoryInWindow(targetWinId, state);
        const vm = await buildDashboardViewModel(targetWinId, true);
        sendResponse({ ok: true, reorderRes, data: vm });
        break;
      }

      case 'RUN_QUARANTINE_AI_CLUSTER': {
        const ctx = await buildWindowContext(message.windowId, true);
        const reviewCandidates = ctx.enrichedTabs.filter(
          (t) => t.idleMeta.isQuarantined || t.idleMeta.shouldQuarantine
        );
        const existingTitles = ctx.tabGroups
          .filter((g) => g.id !== ctx.quarantineGroupId && g.title)
          .map((g) => g.title.trim());

        const aiResults = await runAiSemanticClustering({
          tabs: reviewCandidates,
          aiConfig: state.settings.aiConfig,
          existingGroupTitles: existingTitles
        });
        state.quarantineAiClustersCache = aiResults;
        markStateDirty(300);
        const vm = await buildDashboardViewModel(ctx.windowId, false);
        sendResponse({ ok: true, count: aiResults.length, data: vm });
        break;
      }

      case 'UNDO_AUTO_JOIN': {
        const { logId, windowId } = message;
        const logEntry = (state.recentAutoJoinLogs || []).find((l) => l.id === logId);
        if (logEntry && typeof logEntry.tabId === 'number') {
          bulkMutationDepth += 1;
          try {
            await chrome.tabs.ungroup(logEntry.tabId).catch(() => {});
            state.recentAutoJoinLogs = state.recentAutoJoinLogs.filter((l) => l.id !== logId);
            markStateDirty(500);
          } finally {
            bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
            invalidateWindowSnapshot(windowId);
          }
        }
        const vm = await buildDashboardViewModel(windowId, true);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'DISMISS_AUTO_JOIN_LOGS': {
        state.recentAutoJoinLogs = [];
        markStateDirty(500);
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'RUN_QUICK_NOISE_CLEAN': {
        const mode = message.mode || 'all';
        const ctxBefore = await buildWindowContext(message.windowId, false);
        const vmBefore = await buildDashboardViewModel(ctxBefore.windowId, false);
        let idsToClose = [];
        if (mode === 'duplicates') {
          idsToClose = vmBefore.noiseReport.duplicateCloseIds;
        } else if (mode === 'search') {
          idsToClose = vmBefore.noiseReport.expiredSearchIds;
        } else {
          idsToClose = vmBefore.noiseReport.uniqueQuickCleanIds;
        }
        if (idsToClose.length > 0) {
          const tabById = new Map(ctxBefore.tabs.map((t) => [t.id, t]));
          const groupById = new Map(ctxBefore.tabGroups.map((g) => [g.id, g]));
          const undoSnap = createEmptyUndoSnapshot();
          for (const id of idsToClose) {
            captureTabCloseForUndo(undoSnap, tabById.get(id), groupById, ctxBefore.quarantineGroupId);
          }

          bulkMutationDepth += 1;
          try {
            for (const id of idsToClose) {
              reviewLockSet.delete(id);
              knownQuarantinedTabIds.delete(id);
              delete state.tabTimestamps[id];
              delete state.diskTabSnapshots[id];
            }
            await chrome.tabs.remove(idsToClose).catch(() => {});
          } finally {
            bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
            invalidateWindowSnapshot(vmBefore.windowId);
          }

          pushOperationLedgerEntry(state, {
            category: 'manual',
            actionTitle: mode === 'duplicates' ? `一键去重关闭 ${idsToClose.length} 页` : `噪音快扫清理 ${idsToClose.length} 页`,
            itemCount: idsToClose.length,
            snapshot: undoSnap
          });
          persistReviewSessionAsync();
          markStateDirty(500);
        }
        const vmAfter = await buildDashboardViewModel(vmBefore.windowId, true);
        sendResponse({ ok: true, closedCount: idsToClose.length, data: vmAfter });
        break;
      }

      case 'RESTORE_STASH_ITEM': {
        const { stashId, removeAfterRestore = true, windowId } = message;
        const targetWinId = await resolveCurrentWindowId(windowId);
        const item = (state.stashItems || []).find((s) => s.id === stashId);
        if (item?.url) {
          bulkMutationDepth += 1;
          try {
            await chrome.tabs.create({ windowId: targetWinId, url: item.url, active: true });
            if (removeAfterRestore) {
              state.stashItems = state.stashItems.filter((s) => s.id !== stashId);
              markStateDirty(200);
            }
          } finally {
            bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
            invalidateWindowSnapshot(targetWinId);
          }
        }
        const vm = await buildDashboardViewModel(targetWinId, true);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'DELETE_STASH_ITEM': {
        state.stashItems = (state.stashItems || []).filter((s) => s.id !== message.stashId);
        markStateDirty(200);
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'SAVE_WINDOW_SNAPSHOT': {
        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const { tabs: winTabs, groups: winGroups } = await getWindowSnapshot(targetWinId, true);
        const qGroupId = findWindowQuarantineGroupId(targetWinId, winGroups, state);
        const sortedTabs = [...winTabs].sort((a, b) => a.index - b.index);
        const groupMap = new Map(winGroups.map((g) => [g.id, g]));
        const runtimeGetUrl = (p) => chrome.runtime.getURL(p);

        const pinnedTabs = [];
        const ungroupedTabs = [];
        const orderedGroupIds = [];
        const groupTabBuckets = new Map();
        let validTabCount = 0;

        for (const t of sortedTabs) {
          const b = getParsedUrlBundle(t.url || '');
          if (!t.url || (b.isInternal && !t.url.startsWith('file:'))) continue;
          const item = {
            title: t.title || t.url || 'Untitled',
            url: t.url,
            favIconUrl: getFaviconUrl(t, runtimeGetUrl)
          };
          validTabCount += 1;

          if (t.pinned) {
            pinnedTabs.push(item);
          } else if (typeof t.groupId === 'number' && t.groupId > -1 && groupMap.has(t.groupId)) {
            if (!groupTabBuckets.has(t.groupId)) {
              orderedGroupIds.push(t.groupId);
              groupTabBuckets.set(t.groupId, []);
            }
            groupTabBuckets.get(t.groupId).push(item);
          } else {
            ungroupedTabs.push(item);
          }
        }

        const groupsPayload = orderedGroupIds.map((gid) => {
          const g = groupMap.get(gid);
          return {
            title: g?.title || '未命名组',
            color: g?.color || 'blue',
            collapsed: Boolean(g?.collapsed),
            isQuarantine: gid === qGroupId,
            tabs: groupTabBuckets.get(gid) || []
          };
        });

        const now = Date.now();
        const d = new Date(now);
        const pad = (n) => String(n).padStart(2, '0');
        const defaultName = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (${groupsPayload.length}组 · ${validTabCount}页)`;
        const customName = String(message.name || '').trim();

        const snapshot = {
          id: `win_snap_${now}_${Math.random().toString(36).slice(2, 6)}`,
          name: customName || defaultName,
          createdAt: now,
          groupCount: groupsPayload.length,
          tabCount: validTabCount,
          pinnedTabs,
          groups: groupsPayload,
          ungroupedTabs
        };

        if (!Array.isArray(state.windowSnapshots)) state.windowSnapshots = [];
        state.windowSnapshots.unshift(snapshot);
        state.windowSnapshots = state.windowSnapshots.slice(0, 40);
        await flushStateNow(false);

        const vm = await buildDashboardViewModel(targetWinId, false);
        sendResponse({ ok: true, snapshot, data: vm });
        break;
      }

      case 'RESTORE_WINDOW_SNAPSHOT': {
        const snap = (state.windowSnapshots || []).find((s) => s.id === message.snapshotId);
        if (!snap) throw new Error('未找到该整窗快照');

        const planQueue = [];
        for (const pt of snap.pinnedTabs || []) {
          if (pt?.url) planQueue.push({ url: pt.url, pinned: true, groupIdx: -1 });
        }
        (snap.groups || []).forEach((grp, gIdx) => {
          for (const gt of grp.tabs || []) {
            if (gt?.url) planQueue.push({ url: gt.url, pinned: false, groupIdx: gIdx });
          }
        });
        for (const ut of snap.ungroupedTabs || []) {
          if (ut?.url) planQueue.push({ url: ut.url, pinned: false, groupIdx: -1 });
        }

        if (planQueue.length === 0) {
          throw new Error('该快照内没有可恢复的网页链接');
        }

        bulkMutationDepth += 1;
        let newWinId = null;
        try {
          const first = planQueue[0];
          const createdWin = await chrome.windows.create({
            url: first.url,
            focused: true
          });
          newWinId = createdWin?.id;
          const firstCreatedTabId = createdWin?.tabs?.[0]?.id;

          const groupCreatedTabIds = new Map();
          if (firstCreatedTabId) {
            if (first.pinned) {
              await chrome.tabs.update(firstCreatedTabId, { pinned: true }).catch(() => {});
            } else if (first.groupIdx >= 0) {
              groupCreatedTabIds.set(first.groupIdx, [firstCreatedTabId]);
            }
          }

          for (let i = 1; i < planQueue.length; i++) {
            const item = planQueue[i];
            const createdTab = await chrome.tabs
              .create({
                windowId: newWinId,
                url: item.url,
                pinned: Boolean(item.pinned),
                active: false
              })
              .catch(() => null);
            if (createdTab?.id && item.groupIdx >= 0) {
              if (!groupCreatedTabIds.has(item.groupIdx)) {
                groupCreatedTabIds.set(item.groupIdx, []);
              }
              groupCreatedTabIds.get(item.groupIdx).push(createdTab.id);
            }
          }

          for (const [gIdx, tIds] of groupCreatedTabIds.entries()) {
            const grpMeta = snap.groups[gIdx];
            if (!grpMeta || tIds.length === 0) continue;
            const gid = await chrome.tabs
              .group({
                createProperties: { windowId: newWinId },
                tabIds: tIds
              })
              .catch(() => -1);
            if (typeof gid === 'number' && gid > -1) {
              await chrome.tabGroups
                .update(gid, {
                  title: String(grpMeta.title || '').slice(0, 24),
                  color: grpMeta.color || 'blue',
                  collapsed: Boolean(grpMeta.collapsed)
                })
                .catch(() => {});
            }
          }
        } finally {
          bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
          if (newWinId) invalidateWindowSnapshot(newWinId);
        }

        const vm = await buildDashboardViewModel(message.windowId, true);
        sendResponse({ ok: true, restoredWindowId: newWinId, data: vm });
        break;
      }

      case 'DELETE_WINDOW_SNAPSHOT': {
        state.windowSnapshots = (state.windowSnapshots || []).filter((s) => s.id !== message.snapshotId);
        markStateDirty(200);
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'SWITCH_TO_EXTERNAL_TAB': {
        const targetTabId = Number(message.tabId);
        const targetTabWinId = Number(message.targetWindowId);
        if (targetTabWinId) {
          await chrome.windows.update(targetTabWinId, { focused: true }).catch(() => {});
        }
        if (targetTabId) {
          await chrome.tabs.update(targetTabId, { active: true }).catch(() => {});
        }
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'PULL_EXTERNAL_TAB_HERE': {
        const targetTabId = Number(message.tabId);
        const currentWinId = await resolveCurrentWindowId(message.windowId);
        if (targetTabId) {
          bulkMutationDepth += 1;
          try {
            await chrome.tabs.move(targetTabId, { windowId: currentWinId, index: -1 });
          } finally {
            bulkMutationDepth = Math.max(0, bulkMutationDepth - 1);
            invalidateWindowSnapshot(currentWinId);
          }
        }
        const vm = await buildDashboardViewModel(currentWinId, true);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'RUN_AI_CLUSTER': {
        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const { tabs, groups } = await getWindowSnapshot(targetWinId, true);
        const qGroupId = findWindowQuarantineGroupId(targetWinId, groups, state);
        const ungrouped = tabs.filter(
          (t) => (typeof t.groupId !== 'number' || t.groupId === -1) && !t.pinned
        );
        const existingTitles = groups
          .filter((g) => g.id !== qGroupId && g.title)
          .map((g) => g.title.trim());

        const aiResults = await runAiSemanticClustering({
          tabs: ungrouped,
          aiConfig: state.settings.aiConfig,
          existingGroupTitles: existingTitles
        });
        state.aiClustersCache = aiResults;
        markStateDirty(300);
        const vm = await buildDashboardViewModel(targetWinId, false);
        sendResponse({ ok: true, count: aiResults.length, data: vm });
        break;
      }

      /* ==================== AI 指令、类 Antigravity 提问续接、原地改方案与多步撤销 ==================== */

      case 'RUN_AI_COMMAND': {
        const ctx = await buildWindowContext(message.windowId, true);
        const lang = getActiveLang(state);
        const planResult = await planTabActionsWithAi({
          userPrompt: message.prompt,
          aiConfig: state.settings.aiConfig,
          windowContext: {
            enrichedTabs: ctx.enrichedTabs,
            tabGroups: ctx.tabGroups,
            quarantineGroupId: ctx.quarantineGroupId,
            stashItems: state.stashItems,
            lang
          }
        });

        if (planResult.status === 'needs_clarification' && planResult.questionCard) {
          state.pendingQuestions.unshift(planResult.questionCard);
        } else if (planResult.status === 'needs_approval' && planResult.approvalPlan) {
          state.pendingApprovals.unshift(planResult.approvalPlan);
          state.aiHistoryLogs.unshift({
            id: `hist_${Date.now()}`,
            timestamp: Date.now(),
            source: 'builtin-ai',
            prompt: message.prompt,
            status: 'pending_approval',
            readTrace: planResult.readTrace,
            summary: `📝 **已生成 ${planResult.approvalPlan.items.length} 项待审批操作**：\n\n${planResult.summaryText}`
          });
        } else {
          state.aiHistoryLogs.unshift({
            id: `hist_${Date.now()}`,
            timestamp: Date.now(),
            source: 'builtin-ai',
            prompt: message.prompt,
            status: 'answered',
            readTrace: planResult.readTrace,
            summary: planResult.summaryText
          });
        }
        state.aiHistoryLogs = state.aiHistoryLogs.slice(0, 25);
        markStateDirty(200);
        const vm = await buildDashboardViewModel(ctx.windowId, false);
        sendResponse({ ok: true, planResult, data: vm });
        break;
      }

      case 'ANSWER_AI_QUESTION': {
        const qIdx = (state.pendingQuestions || []).findIndex((q) => q.questionId === message.questionId);
        if (qIdx === -1) throw new Error('该提问卡片已处理或过期');
        const questionCard = state.pendingQuestions[qIdx];

        const ctx = await buildWindowContext(message.windowId, true);
        const lang = getActiveLang(state);
        const planResult = await continueAiAfterQuestion({
          questionCard,
          answersPayload: message.answersPayload,
          aiConfig: state.settings.aiConfig,
          windowContext: {
            enrichedTabs: ctx.enrichedTabs,
            tabGroups: ctx.tabGroups,
            quarantineGroupId: ctx.quarantineGroupId,
            stashItems: state.stashItems,
            lang
          }
        });

        state.pendingQuestions.splice(qIdx, 1);

        if (planResult.status === 'needs_clarification' && planResult.questionCard) {
          state.pendingQuestions.unshift(planResult.questionCard);
        } else if (planResult.status === 'needs_approval' && planResult.approvalPlan) {
          state.pendingApprovals.unshift(planResult.approvalPlan);
          state.aiHistoryLogs.unshift({
            id: `hist_${Date.now()}`,
            timestamp: Date.now(),
            source: 'builtin-ai',
            prompt: questionCard.userPrompt,
            status: 'pending_approval',
            readTrace: planResult.readTrace,
            summary: `📝 **根据你的选项确认已生成 ${planResult.approvalPlan.items.length} 项待审批操作**：\n\n${planResult.summaryText}`
          });
        } else {
          state.aiHistoryLogs.unshift({
            id: `hist_${Date.now()}`,
            timestamp: Date.now(),
            source: 'builtin-ai',
            prompt: questionCard.userPrompt,
            status: 'answered',
            readTrace: planResult.readTrace,
            summary: planResult.summaryText
          });
        }
        state.aiHistoryLogs = state.aiHistoryLogs.slice(0, 25);
        markStateDirty(200);
        const vm = await buildDashboardViewModel(ctx.windowId, false);
        sendResponse({ ok: true, planResult, data: vm });
        break;
      }

      case 'DISMISS_AI_QUESTION': {
        state.pendingQuestions = (state.pendingQuestions || []).filter((q) => q.questionId !== message.questionId);
        markStateDirty(200);
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'REVISE_AI_PLAN': {
        const pIdx = (state.pendingApprovals || []).findIndex((p) => p.planId === message.planId);
        if (pIdx === -1) throw new Error('未找到要修改的待审批方案');
        const existingPlan = state.pendingApprovals[pIdx];

        const ctx = await buildWindowContext(message.windowId, true);
        const lang = getActiveLang(state);
        const planResult = await revisePendingApprovalPlan({
          existingPlan,
          revisionPrompt: message.revisionPrompt,
          aiConfig: state.settings.aiConfig,
          windowContext: {
            enrichedTabs: ctx.enrichedTabs,
            tabGroups: ctx.tabGroups,
            quarantineGroupId: ctx.quarantineGroupId,
            stashItems: state.stashItems,
            lang
          }
        });

        if (planResult.status === 'needs_approval' && planResult.approvalPlan) {
          // 原地替换当前审批卡片！
          state.pendingApprovals[pIdx] = planResult.approvalPlan;
          state.aiHistoryLogs.unshift({
            id: `hist_rev_${Date.now()}`,
            timestamp: Date.now(),
            source: 'builtin-ai',
            prompt: `修改方案：${message.revisionPrompt}`,
            status: 'revised',
            readTrace: planResult.readTrace,
            summary: `🔄 **已按你的新要求更新方案（共 ${planResult.approvalPlan.items.length} 项）**：\n\n${planResult.summaryText}`
          });
        } else if (planResult.status === 'needs_clarification' && planResult.questionCard) {
          state.pendingApprovals.splice(pIdx, 1);
          state.pendingQuestions.unshift(planResult.questionCard);
        } else {
          state.pendingApprovals.splice(pIdx, 1);
          state.aiHistoryLogs.unshift({
            id: `hist_rev_${Date.now()}`,
            timestamp: Date.now(),
            source: 'builtin-ai',
            prompt: `修改方案：${message.revisionPrompt}`,
            status: 'answered',
            readTrace: planResult.readTrace,
            summary: planResult.summaryText
          });
        }

        state.aiHistoryLogs = state.aiHistoryLogs.slice(0, 25);
        markStateDirty(200);
        const vm = await buildDashboardViewModel(ctx.windowId, false);
        sendResponse({ ok: true, planResult, data: vm });
        break;
      }

      case 'APPROVE_AI_PLAN': {
        const outcome = await executeApprovedAiPlan({
          planId: message.planId,
          approvedItemIds: message.approvedItemIds,
          requestedWindowId: message.windowId
        });
        const vm = await buildDashboardViewModel(message.windowId, true);
        sendResponse({ ok: true, outcome, data: vm });
        break;
      }

      case 'REJECT_AI_PLAN': {
        const idx = (state.pendingApprovals || []).findIndex((p) => p.planId === message.planId);
        if (idx !== -1) {
          const removed = state.pendingApprovals.splice(idx, 1)[0];
          state.aiHistoryLogs.unshift({
            id: `hist_rej_${Date.now()}`,
            timestamp: Date.now(),
            source: removed.source,
            prompt: removed.userPrompt || '(MCP 请求)',
            status: 'rejected',
            summary: `✕ 已拒绝取消该操作计划（共 ${removed.items.length} 项未执行）`
          });
          const resolver = mcpPendingApprovalCallbacks.get(message.planId);
          if (resolver) {
            mcpPendingApprovalCallbacks.delete(message.planId);
            resolver({
              approved: false,
              rejectedByUser: true,
              executedCount: 0,
              message: '用户在浏览器侧边栏拒绝了本次操作请求'
            });
          }
          markStateDirty(200);
        }
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'UNDO_OPERATION_BY_ID': {
        const undoneEntry = await undoOperationById(message.opId, message.windowId);
        const vm = await buildDashboardViewModel(message.windowId, true);
        sendResponse({ ok: true, undoneEntry, data: vm });
        break;
      }

      case 'CLEAR_OPERATION_LEDGER': {
        state.operationLedger = [];
        markStateDirty(200);
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'CLEAR_AI_HISTORY': {
        state.aiHistoryLogs = [];
        markStateDirty(300);
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, data: vm });
        break;
      }

      case 'FETCH_AI_MODELS': {
        const draftAiConfig = {
          ...state.settings.aiConfig,
          ...(message.aiConfig || {})
        };
        const models = await fetchAvailableModels({ aiConfig: draftAiConfig });
        state.settings.aiConfig.fetchedModels = models;
        markStateDirty(300);
        sendResponse({ ok: true, models });
        break;
      }

      case 'TOGGLE_MCP_BRIDGE_NOW': {
        const wantConnect = message.enable !== false;
        state.settings = mergeSettings({
          ...state.settings,
          aiConfig: {
            ...state.settings.aiConfig,
            mcpBridgeUserOptIn: wantConnect,
            enableLocalMcpBridge: wantConnect
          }
        });
        let connRes = { connected: false, reason: 'disabled' };
        if (wantConnect) {
          connRes = await ensureMcpBridgeConnection({ manual: true });
          if (!connRes.connected) {
            state.settings.aiConfig.enableLocalMcpBridge = false;
            state.settings.aiConfig.mcpBridgeUserOptIn = false;
          }
        } else {
          await ensureMcpBridgeConnection({ manual: true });
        }
        await flushStateNow(false);
        const vm = await buildDashboardViewModel(message.windowId, false);
        sendResponse({ ok: true, connRes, data: vm });
        break;
      }

      case 'GET_SETTINGS_STATE': {
        sendResponse({
          ok: true,
          data: {
            settings: state.settings,
            stashCount: (state.stashItems || []).length,
            snapshotCount: (state.windowSnapshots || []).length,
            ledgerCount: (state.operationLedger || []).length,
            protectedUrlCount: Object.keys(state.protectedUrls || {}).length,
            mcpConnected
          }
        });
        break;
      }

      case 'UPDATE_SETTINGS': {
        state.settings = mergeSettings({
          ...state.settings,
          ...(message.settingsPatch || {}),
          aiConfig: {
            ...state.settings.aiConfig,
            ...(message.settingsPatch?.aiConfig || {})
          }
        });
        // 当用户未自定义待清理组名（仍为默认中/英组名）且切换了界面语言时，自动将顶部标签组标题同步为对应语言
        if (
          message.settingsPatch?.uiLanguage !== undefined &&
          message.settingsPatch?.quarantineGroupTitle === undefined
        ) {
          const curTitle = String(state.settings.quarantineGroupTitle || '').trim();
          if (!curTitle || curTitle === '⏳ 待清理' || curTitle === '⏳ Quarantine') {
            state.settings.quarantineGroupTitle =
              getActiveLang(state) === 'en' ? '⏳ Quarantine' : '⏳ 待清理';
          }
        }
        state.operationLedger = pruneOperationLedger(
          state.operationLedger,
          state.settings.undoRetentionDays
        );
        await flushStateNow(false);
        if (state.settings.aiConfig?.enableLocalMcpBridge) {
          mcpOfflineCircuitTripped = false;
          await ensureMcpBridgeConnection({ manual: true });
        } else {
          await ensureMcpBridgeConnection({ manual: false });
        }

        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const qGroupId = state.quarantineGroupMap[targetWinId] ?? -1;
        if (qGroupId > -1) {
          scheduleQuarantineTitleSync(targetWinId, qGroupId, 50);
        }
        scheduleExternalSync(targetWinId, 'settings_updated', 30);
        sendResponse({ ok: true, settings: state.settings });
        break;
      }

      case 'EXTRACT_DOMAIN_RULES': {
        const targetWinId = await resolveCurrentWindowId(message.windowId);
        const { tabs, groups } = await getWindowSnapshot(targetWinId, true);
        const qGroupId = findWindowQuarantineGroupId(targetWinId, groups, state);
        const extracted = extractSuggestedDomainRules(tabs, groups, qGroupId);
        sendResponse({ ok: true, rules: extracted });
        break;
      }

      case 'TEST_AI_CONNECTION': {
        const res = await testAiConnection({ aiConfig: message.aiConfig || state.settings.aiConfig });
        sendResponse({ ok: true, result: res });
        break;
      }

      case 'EXPORT_BACKUP': {
        const payload = exportBackupPayload(state);
        sendResponse({ ok: true, jsonText: payload });
        break;
      }

      case 'IMPORT_BACKUP': {
        appState = importBackupPayload(message.jsonText, state);
        await flushStateNow(false);
        broadcastUiRefresh('backup_imported');
        sendResponse({
          ok: true,
          settings: appState.settings,
          stashCount: appState.stashItems.length,
          snapshotCount: (appState.windowSnapshots || []).length
        });
        break;
      }

      default:
        sendResponse({ ok: false, error: `未知操作类型: ${type}` });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true;
});
