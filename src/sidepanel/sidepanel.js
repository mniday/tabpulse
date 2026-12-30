/**
 * TabPulse 标签管家 - 高性能常驻侧边栏控制器 (v1.3)
 * 新增：
 * 1) 全量 GFM Markdown 安全渲染（表格含转义竖线 \| 、代码块、行内代码、列表、标题、引用、链接）
 * 2) 类 Antigravity 交互提问卡片（单选/多选推荐项 + 每题自由手动输入框）
 * 3) 待审批方案原地对话修改输入框（保留上下文就地替换方案，无需推倒重来）
 * 4) 📌 原地单页持久化免清理按钮（不建组、自动移出待清理、跨重启永久免清理）
 * 5) 7 天可配置多步操作独立撤销账本（覆盖每一次 AI / MCP 与手动操作，支持筛选与任意单条独立撤销）
 */
import { TAB_GROUP_COLORS } from '../shared/constants.js';
import { renderMarkdown, escapeHtmlSafe as escapeHtml } from '../shared/markdown.js';
import { resolveUiLanguage, t } from '../shared/i18n.js';
import {
  formatCategoryToMarkdown,
  formatStashToMarkdown,
  formatWindowSnapshotToMarkdown
} from '../shared/markdown-export.js';
import { ensureOriginPermissionForUrl } from '../shared/permissions.js';

const THEME_ORDER = ['warm-paper', 'geek-dark', 'fluent-light'];
const THEME_I18N_KEYS = {
  'warm-paper': 'themeWarm',
  'geek-dark': 'themeDark',
  'fluent-light': 'themeLight'
};

function curLang() {
  return resolveUiLanguage(uiState.vm?.settings?.uiLanguage || 'auto');
}

function tr(key, vars = {}) {
  return t(key, vars, curLang());
}

function isEditableInputFocused(el = document.activeElement) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = String(el.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(type);
  }
  return false;
}

function keepReviewPaneKeyboardFocus() {
  if (uiState.activePane !== 'review') return;
  if (isEditableInputFocused(document.activeElement)) return;
  try {
    window.focus();
    document.getElementById('pane-review')?.focus({ preventScroll: true });
  } catch {
    // ignore
  }
  requestAnimationFrame(() => {
    if (uiState.activePane !== 'review') return;
    if (isEditableInputFocused(document.activeElement)) return;
    try {
      document.getElementById('pane-review')?.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  });
}

async function copyMarkdownToClipboard(mdText) {
  if (!mdText) {
    showToast(tr('toastNothingToCopy'));
    return;
  }
  try {
    await navigator.clipboard.writeText(mdText);
    showToast(tr('toastCopiedMd'));
  } catch {
    showToast(tr('copyFailed'));
  }
}

const uiState = {
  activePane: 'review',
  reviewViewMode: 'category',           // 'category' (按相关分类聚合，默认) | 'time' (按闲置时长平铺)
  collapsedQCatIds: new Set(),          // 已折叠的待清理分类 ID
  qCatTitleDrafts: new Map(),           // catId -> 用户手改的待建组名草稿
  quarantineAiLoading: false,           // 待清理面板 AI 细分加载态
  aiSubView: 'chat',                    // 'chat' (仿 Gemini 主对话台) | 'undo' (撤销账本二级页) | 'history' (历史对话二级页)
  showAiPromptsOverride: false,         // 点击底部 + 号时手动展开快捷指令气泡
  activeAiSessionTurn: null,            // 当前对话轮次 { prompt, replyMarkdown, readTrace }，避免把旧历史堆在主界面
  stashSubMode: 'links',                // 'links' (单页暂存) | 'snapshots' (整窗会话快照)
  expandedSnapshotIds: new Set(),       // 已展开明细的整窗快照 ID
  dirtyPanes: new Set(['review', 'cluster', 'ai', 'stash']),
  vm: null,
  focusIndex: 0,
  selectedReviewIds: new Set(),
  approvalChecksByPlan: new Map(),      // planId -> Set<itemId>
  planRevisionDrafts: new Map(),        // planId -> string (保存用户在审批单内正在敲的修改意见草稿)
  revisingPlanId: null,                 // 正在请求 AI 修改中的 planId
  questionDrafts: new Map(),            // questionId -> { selectedByQ: Map<qId, Set<string>>, customByQ: Map<qId, string>, extraNote: string }
  answeringQuestionId: null,            // 正在提交回答中的 questionId
  ledgerFilter: 'all',                  // 'all' | 'ai' | 'manual'
  lastSeenTopInteractiveId: null,
  expandedProtectedGroupId: null,
  showNoiseDetails: false,
  tabSearchQuery: '',
  stashSearchQuery: '',
  aiLoading: false,
  aiCmdLoading: false,
  aiElapsedSec: 0,
  inflightMutations: 0
};

const isExtensionEnv = typeof chrome !== 'undefined' && Boolean(chrome?.runtime?.id);

let swLifecyclePort = null;

function syncSidePanelSessionToSw() {
  if (!isExtensionEnv || !chrome?.runtime?.connect) return;
  try {
    if (!swLifecyclePort) {
      swLifecyclePort = chrome.runtime.connect({ name: 'tabpulse-sidepanel' });
      swLifecyclePort.onDisconnect.addListener(() => {
        swLifecyclePort = null;
      });
    }
    swLifecyclePort.postMessage({
      type: 'SIDEPANEL_STATE',
      windowId: uiState.vm?.windowId ?? null,
      activePane: uiState.activePane,
      viewMode: uiState.reviewViewMode
    });
  } catch {
    swLifecyclePort = null;
  }
}

/* ==================== 通用格式化工具 ==================== */

function formatSavedMemory(mb) {
  const num = Number(mb) || 0;
  if (num >= 1024) {
    return `${(num / 1024).toFixed(2)} GB`;
  }
  return `${Math.round(num)} MB`;
}

function formatRelativeDateBucket(ts) {
  const now = new Date();
  const d = new Date(ts || Date.now());
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= startOfToday) return tr('dateToday');
  if (d.getTime() >= startOfToday - 6 * 86_400_000) return tr('dateThisWeek');
  return tr('dateEarlier');
}

function formatTimeHHMM(ts) {
  const d = new Date(ts || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderFaviconHtml(item) {
  const initial = (item.host || item.title || 'W').replace(/^www\./i, '').charAt(0).toUpperCase();
  if (item.favIconUrl) {
    return `<img class="tab-favicon" src="${escapeHtml(item.favIconUrl)}" alt="" loading="lazy" data-fallback="${escapeHtml(initial)}" />`;
  }
  return `<span class="favicon-fallback">${escapeHtml(initial)}</span>`;
}

let toastTimer = null;
function showToast(text) {
  const el = document.getElementById('toastBanner');
  if (!el) return;
  el.textContent = text;
  el.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), 2200);
}

let appliedTheme = null;
function applyThemeToDom(themeName) {
  const valid = THEME_ORDER.includes(themeName) ? themeName : 'warm-paper';
  appliedTheme = valid;
  document.documentElement.setAttribute('data-theme', valid);
  const shortEl = document.getElementById('themeLabelShort');
  if (shortEl) shortEl.textContent = tr(THEME_I18N_KEYS[valid]);
}

function applyStaticChromeLabels() {
  const lang = curLang();
  document.documentElement.lang = lang;
  document.title = tr('brandName');
  const setTxt = (id, key) => {
    const el = document.getElementById(id);
    if (el) el.textContent = tr(key);
  };
  const setTip = (id, key) => {
    const el = document.getElementById(id);
    if (el) el.title = tr(key);
  };

  setTxt('brandNameText', 'brandName');
  setTxt('btnSweepLabel', 'btnSweep');
  setTxt('langToggleShort', 'btnLangShort');
  setTxt('tabLabelReview', 'tabReview');
  setTxt('tabLabelCluster', 'tabCluster');
  setTxt('tabLabelAi', 'tabAi');
  setTxt('tabLabelStash', 'tabStash');
  setTxt('lockPeekHintPill', 'lockPeekHint');
  setTxt('btnLocalRefresh', 'btnLocalRefresh');
  setTxt('btnCreateWindowSnapshot', 'btnSaveSnapshot');

  setTip('btnSweepNow', 'btnSweepTitle');
  setTip('btnCycleTheme', 'btnThemeCycleTitle');
  setTip('btnToggleLang', 'btnLangTitle');
  setTip('btnOpenSettings', 'btnSettingsTitle');
  setTip('btnToggleMemoryMode', 'memToggleTitle');
  setTip('btnFlushDiskNow', 'btnFlushNowTitle');
  setTip('lockPeekHintPill', 'lockPeekTitle');
  setTip('btnBatchKeepSelected', 'tipBatchKeep');
  setTip('btnBatchStashSelected', 'tipBatchStash');
  setTip('btnOpenUndoView', 'tipOpenUndoView');
  setTip('btnOpenHistoryView', 'tipOpenHistoryView');
  setTip('mcpStatusBadge', 'tipMcpToggle');
  setTip('btnToggleAiPrompts', 'tipToggleAiPrompts');
  setTip('aiModelStatusText', 'tipModelSettings');
  setTip('btnSendAiCommand', 'tipSendAi');
  setTip('btnCopyStashMd', 'tipCopyStashMd');

  const inpSearch = document.getElementById('inputTabSearch');
  if (inpSearch) inpSearch.placeholder = tr('searchAllPlaceholder');
  const inpStash = document.getElementById('inputStashSearch');
  if (inpStash) inpStash.placeholder = tr('stashSearchPlaceholder');
  const inpSnap = document.getElementById('inputSnapshotName');
  if (inpSnap) inpSnap.placeholder = tr('snapshotInputPlaceholder');
  const txtAi = document.getElementById('txtAiCommand');
  if (txtAi) txtAi.placeholder = tr('aiInputPlaceholder');

  const sugs = document.querySelectorAll('#aiSuggestionsStack .ai-suggestion-bubble');
  const sugKeys = ['aiSug1', 'aiSug2', 'aiSug3'];
  sugs.forEach((btn, idx) => {
    if (sugKeys[idx]) {
      const text = tr(sugKeys[idx]);
      btn.textContent = text;
      btn.dataset.quickPrompt = text;
    }
  });

  const undoBtnSpan = document.querySelector('#btnOpenUndoView > span:first-child');
  if (undoBtnSpan) undoBtnSpan.textContent = tr('aiBtnUndo');
  const histBtnSpan = document.querySelector('#btnOpenHistoryView > span:first-child');
  if (histBtnSpan) histBtnSpan.textContent = tr('aiBtnHistory');
}

function attachFaviconFallbacksIn(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('img.tab-favicon:not([data-bound-error])').forEach((img) => {
    img.dataset.boundError = '1';
    img.addEventListener(
      'error',
      () => {
        const span = document.createElement('span');
        span.className = 'favicon-fallback';
        span.textContent = img.dataset.fallback || 'W';
        img.replaceWith(span);
      },
      { once: true }
    );
  });
}

/* ==================== 后台消息通信 (含独立预览 Demo 兜底) ==================== */

function createStandaloneDemoVm() {
  const now = Date.now();
  return {
    windowId: 1,
    quarantineGroupId: 99,
    mcpConnected: false,
    settings: {
      theme: 'warm-paper',
      normalStaleHours: 24,
      searchStaleHours: 2,
      undoRetentionDays: 7,
      quarantineMemoryMode: 'keep-in-memory',
      aiConfig: {
        model: 'deepseek-reasoner',
        reasoningEffort: 'high'
      }
    },
    activeReviewTabId: 101,
    stats: {
      totalTabs: 136,
      protectedGroupCount: 15,
      protectedSingleTabCount: 1,
      ungroupedCount: 26,
      staleReviewCount: 28,
      discardedCount: 8,
      estimatedSavedMb: 440
    },
    reviewQueue: [
      {
        id: 101,
        title: 'SecurityGroup | EC2 | us-east-1 (控制台)',
        url: 'https://us-east-1.console.aws.amazon.com/ec2/home',
        host: 'us-east-1.console.aws.amazon.com',
        discarded: false,
        isUrlProtected: false,
        idleMeta: { idleMs: 310_000_000, idleText: '3天14小时', compactIdleText: '3d 14h', heatLevel: 'cold', isSearch: false, isReviewLocked: true }
      },
      {
        id: 102,
        title: 'Lightsail (us-west-2 控制台)',
        url: 'https://us-west-2.console.aws.amazon.com/ls/webapp/home',
        host: 'us-west-2.console.aws.amazon.com',
        discarded: true,
        isUrlProtected: false,
        idleMeta: { idleMs: 220_000_000, idleText: '2天13小时', compactIdleText: '2d 13h', heatLevel: 'cold', isSearch: false, isReviewLocked: true }
      }
    ],
    reviewCategories: [
      {
        id: 'qcat_demo_aws',
        kind: 'topic-cluster',
        badge: '🧩 同站专题',
        title: 'AWS',
        subtitle: '涉及：us-east-1.console.aws.amazon.com / us-west-2.console.aws.amazon.com',
        suggestedGroupTitle: 'AWS',
        existingGroupId: null,
        existingGroupTitle: null,
        color: 'orange',
        tabIds: [101, 102],
        oldestIdleText: '3天14小时',
        oldestCompactIdle: '3d 14h',
        oldestHeatLevel: 'cold',
        tabs: [
          {
            id: 101,
            title: 'SecurityGroup | EC2 | us-east-1 (控制台)',
            url: 'https://us-east-1.console.aws.amazon.com/ec2/home',
            host: 'us-east-1.console.aws.amazon.com',
            discarded: false,
            isUrlProtected: false,
            idleMeta: { idleMs: 310_000_000, idleText: '3天14小时', compactIdleText: '3d 14h', heatLevel: 'cold', isSearch: false, isReviewLocked: true }
          },
          {
            id: 102,
            title: 'Lightsail (us-west-2 控制台)',
            url: 'https://us-west-2.console.aws.amazon.com/ls/webapp/home',
            host: 'us-west-2.console.aws.amazon.com',
            discarded: true,
            isUrlProtected: false,
            idleMeta: { idleMs: 220_000_000, idleText: '2天13小时', compactIdleText: '2d 13h', heatLevel: 'cold', isSearch: false, isReviewLocked: true }
          }
        ]
      }
    ],
    reviewCategoryOrderedIds: [101, 102],
    protectedGroups: [
      { id: 1, title: 'GitHub', color: 'pink', tabCount: 10, oldestIdleText: '18小时前', oldestCompactIdle: '18h', oldestHeatLevel: 'warm', tabs: [] },
      { id: 2, title: 'Frontend', color: 'blue', tabCount: 6, oldestIdleText: '2天前', oldestCompactIdle: '2d', oldestHeatLevel: 'stale', tabs: [] }
    ],
    existingGroupSuggestions: [],
    recentAutoJoinLogs: [],
    localClusters: [],
    aiClusters: [],
    ungroupedTabs: [
      { id: 501, title: 'DeepSeek 用量统计面板', url: 'https://platform.deepseek.com/usage', host: 'platform.deepseek.com', discarded: false, isUrlProtected: true, idleMeta: { idleText: '1天10小时', heatLevel: 'stale', isSearch: false, isUrlProtected: true } }
    ],
    noiseReport: {
      duplicateGroupCount: 2,
      duplicateTabCount: 2,
      duplicateCloseIds: [601, 602],
      duplicateGroups: [],
      expiredSearchCount: 5,
      expiredSearchIds: [701],
      expiredSearchTabs: [],
      blankTabCount: 0,
      totalNoiseCount: 7
    },
    stashItems: [],
    pendingQuestions: [
      {
        questionId: 'demo_q1',
        createdAt: now - 5000,
        userPrompt: '帮我设置一下不要把Deepseek的这个网页关闭，到时间了也不要给我放到待清理里面',
        contextSummary: '已检索到 **3 个** 与 `DeepSeek` 相关的标签页：\n\n| tabId | 标题 | 当前位置 |\n|---|---|---|\n| 301 | DeepSeek Usage | ⏳ 待清理 |\n| 302 | DeepSeek \\| 深度求索 | 未分组 |\n| 303 | DeepSeek 开放平台 | 未分组 |',
        questions: [
          {
            id: 'q1',
            question: '你要将哪一个（或哪几个）页面设为持久化保留？',
            multiSelect: true,
            options: [
              '(推荐) DeepSeek 用量页 (platform.deepseek.com/usage · 当前在待清理组)',
              'DeepSeek 官网首页 (www.deepseek.com)',
              'DeepSeek API Keys 页 (platform.deepseek.com/api_keys)'
            ]
          },
          {
            id: 'q2',
            question: '采用哪种方式保存，以及其余几个 DeepSeek 页面怎么处理？',
            multiSelect: false,
            options: [
              '(推荐) 📌 原地单页持久免清理锁（不新建组），其余 DeepSeek 页面保持不动',
              '📌 原地单页持久免清理锁（不新建组），并直接关闭其余 DeepSeek 页面',
              '新建一个 [DeepSeek] 受保护标签组把选中页放进去'
            ]
          }
        ]
      }
    ],
    pendingApprovals: [],
    operationLedger: [
      { opId: 'op_1', timestamp: now - 120_000, category: 'ai', actionTitle: '提取 4 个 AWS 页面新建 [AWS] 分组', itemCount: 4, undone: false },
      { opId: 'op_2', timestamp: now - 300_000, category: 'manual', actionTitle: '审阅关闭：旧版百度搜索页', itemCount: 1, undone: false }
    ],
    aiHistoryLogs: []
  };
}

let demoVmCache = null;

async function sendRpc(type, payload = {}) {
  if (!isExtensionEnv) {
    if (!demoVmCache) demoVmCache = createStandaloneDemoVm();
    if (type === 'UPDATE_SETTINGS' && payload.settingsPatch?.theme) {
      demoVmCache.settings.theme = payload.settingsPatch.theme;
      return { ok: true, settings: demoVmCache.settings };
    }
    return { ok: true, data: demoVmCache };
  }
  const resp = await chrome.runtime.sendMessage({ type, ...payload });
  if (!resp?.ok) {
    throw new Error(resp?.error || tr('rpcErrorDefault'));
  }
  return resp;
}

/* ==================== 页签 1 渲染：待清理审阅台（支持按相关分类聚合 & 按时间平铺） ==================== */

function getEffectiveReviewQueue(vm = uiState.vm) {
  if (!vm) return [];
  const rawQueue = vm.reviewQueue || [];
  if (uiState.reviewViewMode === 'category' && Array.isArray(vm.reviewCategories) && vm.reviewCategories.length > 0) {
    const ordered = [];
    const seen = new Set();
    for (const cat of vm.reviewCategories) {
      for (const t of cat.tabs || []) {
        if (t && !seen.has(t.id)) {
          seen.add(t.id);
          ordered.push(t);
        }
      }
    }
    // 兜底防漏：若有任何未出现在分类里的条目追加在末尾
    for (const t of rawQueue) {
      if (t && !seen.has(t.id)) {
        seen.add(t.id);
        ordered.push(t);
      }
    }
    return ordered;
  }
  return rawQueue;
}

function findCategoryMetaForTab(tabId, categories = []) {
  for (const cat of categories) {
    const idx = (cat.tabs || []).findIndex((t) => t.id === tabId);
    if (idx !== -1) {
      return {
        cat,
        posInCat: idx + 1,
        totalInCat: cat.tabs.length
      };
    }
  }
  return null;
}

function getCurrentFocusTab(queue) {
  if (!queue || queue.length === 0) return null;
  if (uiState.vm?.activeReviewTabId) {
    const idx = queue.findIndex((t) => t.id === uiState.vm.activeReviewTabId);
    if (idx !== -1) {
      uiState.focusIndex = idx;
      return queue[idx];
    }
  }
  if (uiState.focusIndex >= queue.length) uiState.focusIndex = 0;
  if (uiState.focusIndex < 0) uiState.focusIndex = 0;
  return queue[uiState.focusIndex];
}

let lastFlashcardSig = '';

function renderReviewRowInnerHtml(tab, idxInEffectiveQueue, checked) {
  return `
    <input type="checkbox" class="row-check" data-action="toggle-select" data-tab-id="${tab.id}" ${checked ? 'checked' : ''} />
    ${renderFaviconHtml(tab)}
    <div class="row-main" data-action="jump-review-index" data-index="${idxInEffectiveQueue}" data-tab-id="${tab.id}" title="${escapeHtml(tr('tipJumpReview'))}\n${escapeHtml(tab.url)}">
      <div class="row-title">${escapeHtml(tab.title)}</div>
      <div class="row-sub">
        <span class="domain-chip">${escapeHtml(tab.host)}</span>
        ${tab.idleMeta.isSearch ? `<span class="tag-mini search-tag">${escapeHtml(tr('tagSearchShort'))}</span>` : ''}
        ${tab.discarded ? `<span class="tag-mini sleep-tag">${escapeHtml(tr('tagSleepShort'))}</span>` : ''}
      </div>
    </div>
    <div class="row-right">
      <span class="idle-badge" data-heat="${escapeHtml(tab.idleMeta.heatLevel)}">${escapeHtml(tab.idleMeta.compactIdleText)}</span>
      <div class="row-hover-actions">
        <button class="row-action-icon" data-action="toggle-protect-tab" data-tab-id="${tab.id}" title="${escapeHtml(tr('tipPinForever'))}">📌</button>
        <button class="row-action-icon" data-action="single-keep" data-tab-id="${tab.id}" title="${escapeHtml(tr('tipSingleKeep'))}">↩</button>
        <button class="row-action-icon" data-action="single-stash" data-tab-id="${tab.id}" title="${escapeHtml(tr('tipSingleStash'))}">📎</button>
        <button class="row-action-icon danger" data-action="single-close" data-tab-id="${tab.id}" title="${escapeHtml(tr('tipSingleClose'))}">✕</button>
      </div>
    </div>
  `;
}

function patchReviewRows(rowsBox, queue, focusTabId) {
  const lang = curLang();
  const existingMap = new Map();
  for (const child of rowsBox.children) {
    const rid = Number(child.dataset.rowTabId);
    if (rid) existingMap.set(rid, child);
  }

  const activeIds = new Set();
  for (let idx = 0; idx < queue.length; idx++) {
    const tab = queue[idx];
    activeIds.add(tab.id);
    const checked = uiState.selectedReviewIds.has(tab.id);
    const isCurrent = focusTabId === tab.id;
    const sig = `${lang}\0${tab.title}\0${tab.host}\0${tab.idleMeta.compactIdleText}\0${tab.idleMeta.heatLevel}\0${tab.discarded ? 1 : 0}\0${tab.idleMeta.isSearch ? 1 : 0}\0${checked ? 1 : 0}\0${isCurrent ? 1 : 0}\0${idx}`;
    const coreKey = `${lang}\0${tab.title}\0${tab.host}\0${tab.favIconUrl}`;

    let rowEl = existingMap.get(tab.id);
    if (!rowEl) {
      rowEl = document.createElement('div');
      rowEl.dataset.rowTabId = String(tab.id);
    }

    if (rowEl.dataset.sig !== sig) {
      rowEl.dataset.sig = sig;
      rowEl.className = `tab-row${isCurrent ? ' reviewing-now' : ''}`;
      rowEl.dataset.heat = tab.idleMeta.heatLevel;

      const mainEl = rowEl.querySelector('.row-main');
      if (mainEl && rowEl.dataset.coreKey === coreKey) {
        const chk = rowEl.querySelector('.row-check');
        if (chk) chk.checked = checked;
        mainEl.dataset.index = String(idx);
        const badge = rowEl.querySelector('.idle-badge');
        if (badge) {
          badge.dataset.heat = tab.idleMeta.heatLevel;
          badge.textContent = tab.idleMeta.compactIdleText;
        }
      } else {
        rowEl.dataset.coreKey = coreKey;
        rowEl.innerHTML = renderReviewRowInnerHtml(tab, idx, checked);
        attachFaviconFallbacksIn(rowEl);
      }
    }

    const currentAtIdx = rowsBox.children[idx];
    if (currentAtIdx !== rowEl) {
      rowsBox.insertBefore(rowEl, currentAtIdx || null);
    }
  }

  for (const [oldId, oldEl] of existingMap.entries()) {
    if (!activeIds.has(oldId)) {
      oldEl.remove();
    }
  }
}

function renderQuarantineCategories(categoriesBox, categories, effectiveIndexByTabId, focusTabId) {
  const htmlParts = [];

  for (const cat of categories) {
    const tabs = cat.tabs || [];
    if (tabs.length === 0) continue;

    const isCollapsed = uiState.collapsedQCatIds.has(cat.id);
    const tabIdsStr = tabs.map((t) => t.id).join(',');
    const selectedInCatCount = tabs.filter((t) => uiState.selectedReviewIds.has(t.id)).length;
    const allInCatChecked = selectedInCatCount === tabs.length;
    const isPartial = selectedInCatCount > 0 && !allInCatChecked;
    const swatch = TAB_GROUP_COLORS[cat.color]?.hex || '#C46A2B';

    const canPackNewGroup =
      !cat.existingGroupId &&
      cat.kind !== 'other-loose' &&
      cat.kind !== 'expired-search' &&
      tabs.length >= 2;
    const draftTitle = uiState.qCatTitleDrafts.get(cat.id) ?? (cat.suggestedGroupTitle || cat.title);

    const titleControlHtml = canPackNewGroup
      ? `<input
           type="text"
           class="q-cat-title-input"
           data-qcat-title-id="${escapeHtml(cat.id)}"
           value="${escapeHtml(draftTitle)}"
           title="${escapeHtml(tr('tipEditCatTitle'))}"
         />`
      : `<span class="q-cat-static-title" title="${escapeHtml(cat.title)}">${escapeHtml(cat.title)}</span>`;

    let packBtnHtml = '';
    if (cat.existingGroupId) {
      const shortGrp = (cat.existingGroupTitle || cat.title).slice(0, 10);
      packBtnHtml = `
        <button
          type="button"
          class="q-cat-act-btn primary"
          data-action="qcat-pack-group"
          data-cat-id="${escapeHtml(cat.id)}"
          data-tab-ids="${tabIdsStr}"
          data-existing-group-id="${cat.existingGroupId}"
          data-default-title="${escapeHtml(cat.existingGroupTitle || cat.title)}"
          data-color="${escapeHtml(cat.color || 'blue')}"
          title="${escapeHtml(tr('tipJoinExistingGroup', { title: cat.existingGroupTitle || cat.title }))}"
        >
          ${escapeHtml(tr('btnJoinGroup', { title: shortGrp }))}
        </button>
      `;
    } else if (canPackNewGroup) {
      packBtnHtml = `
        <button
          type="button"
          class="q-cat-act-btn primary"
          data-action="qcat-pack-group"
          data-cat-id="${escapeHtml(cat.id)}"
          data-tab-ids="${tabIdsStr}"
          data-default-title="${escapeHtml(cat.suggestedGroupTitle || cat.title)}"
          data-color="${escapeHtml(cat.color || 'orange')}"
          title="${escapeHtml(tr('tipPackNewGroup', { count: tabs.length }))}"
        >
          ${escapeHtml(tr('btnPackGroup'))}
        </button>
      `;
    }

    const rowsHtml = isCollapsed
      ? ''
      : `<div class="q-cat-rows">
          ${tabs
            .map((tab) => {
              const checked = uiState.selectedReviewIds.has(tab.id);
              const isCurrent = focusTabId === tab.id;
              const qIdx = effectiveIndexByTabId.get(tab.id) ?? 0;
              return `
                <div class="tab-row${isCurrent ? ' reviewing-now' : ''}" data-heat="${escapeHtml(tab.idleMeta.heatLevel)}" data-row-tab-id="${tab.id}">
                  ${renderReviewRowInnerHtml(tab, qIdx, checked)}
                </div>
              `;
            })
            .join('')}
        </div>`;

    htmlParts.push(`
      <div class="q-cat-card${isCollapsed ? ' collapsed' : ''}" data-qcat-card-id="${escapeHtml(cat.id)}">
        <div class="q-cat-head">
          <div class="q-cat-top-line">
            <div class="q-cat-title-wrap">
              <input
                type="checkbox"
                class="row-check qcat-master-check"
                data-action="toggle-qcat-select"
                data-tab-ids="${tabIdsStr}"
                data-partial="${isPartial ? '1' : '0'}"
                ${allInCatChecked ? 'checked' : ''}
                title="${escapeHtml(tr('tipCatCheckAll', { count: tabs.length }))}"
              />
              <button
                type="button"
                class="q-cat-collapse-btn"
                data-action="toggle-qcat-collapse"
                data-cat-id="${escapeHtml(cat.id)}"
                title="${escapeHtml(isCollapsed ? tr('tipCatExpand') : tr('tipCatCollapse'))}"
              >
                ${isCollapsed ? '▶' : '▼'}
              </button>
              <span class="group-dot" style="background:${swatch}; flex-shrink:0;"></span>
              <span class="cluster-badge" style="flex-shrink:0;">${escapeHtml(cat.badge)}</span>
              ${titleControlHtml}
            </div>
            <span class="idle-badge" data-heat="${escapeHtml(cat.oldestHeatLevel || 'stale')}" title="${escapeHtml(tr('tipCatOldest', { count: tabs.length, idle: cat.oldestIdleText }))}">
              ${escapeHtml(tr('catCountBadge', { count: tabs.length, idle: cat.oldestCompactIdle }))}
            </span>
          </div>

          ${cat.subtitle ? `<div class="q-cat-sub" title="${escapeHtml(cat.subtitle)}">${escapeHtml(cat.subtitle)}</div>` : ''}

          <div class="q-cat-actions">
            ${packBtnHtml}
            <button
              type="button"
              class="q-cat-act-btn keep"
              data-action="qcat-keep-all"
              data-tab-ids="${tabIdsStr}"
              data-cat-title="${escapeHtml(cat.title)}"
              title="${escapeHtml(tr('tipCatKeepAll', { count: tabs.length }))}"
            >
              ${escapeHtml(tr('btnCatKeep'))}
            </button>
            <button
              type="button"
              class="q-cat-act-btn"
              data-action="qcat-stash-all"
              data-tab-ids="${tabIdsStr}"
              data-cat-title="${escapeHtml(cat.title)}"
              title="${escapeHtml(tr('tipCatStashAll', { count: tabs.length }))}"
            >
              ${escapeHtml(tr('btnCatStash'))}
            </button>
            <button
              type="button"
              class="q-cat-act-btn danger"
              data-action="qcat-close-all"
              data-tab-ids="${tabIdsStr}"
              data-cat-title="${escapeHtml(cat.title)}"
              title="${escapeHtml(tr('tipCatCloseAll', { count: tabs.length }))}"
            >
              ${escapeHtml(tr('btnCatClose'))}
            </button>
            <button
              type="button"
              class="q-cat-act-btn"
              data-action="qcat-copy-md"
              data-cat-id="${escapeHtml(cat.id)}"
              title="${escapeHtml(tr('btnCopyMdFull'))}"
            >
              ${escapeHtml(tr('btnCopyMd'))}
            </button>
          </div>
        </div>
        ${rowsHtml}
      </div>
    `);
  }

  categoriesBox.innerHTML = htmlParts.join('');
  categoriesBox.querySelectorAll('.qcat-master-check[data-partial="1"]').forEach((chk) => {
    chk.indeterminate = true;
  });
  attachFaviconFallbacksIn(categoriesBox);
}

function renderReviewPane() {
  const vm = uiState.vm;
  if (!vm) return;

  const rawQueue = vm.reviewQueue || [];
  const categories = vm.reviewCategories || [];
  const queue = getEffectiveReviewQueue(vm);

  const validIds = new Set(queue.map((t) => t.id));
  for (const id of [...uiState.selectedReviewIds]) {
    if (!validIds.has(id)) uiState.selectedReviewIds.delete(id);
  }

  const memMode = vm.settings?.quarantineMemoryMode || 'keep-in-memory';
  const btnMemMode = document.getElementById('btnToggleMemoryMode');
  const btnFlushNow = document.getElementById('btnFlushDiskNow');
  const ramSummaryEl = document.getElementById('ramSummaryText');

  if (memMode === 'discard-to-disk') {
    btnMemMode.textContent = tr('memDisk');
    btnFlushNow.style.display = 'none';
    ramSummaryEl.textContent = `${vm.stats.discardedCount} (~${formatSavedMemory(vm.stats.estimatedSavedMb)})`;
  } else {
    btnMemMode.textContent = tr('memKeep');
    const hasUndiscardedInQ = rawQueue.some((t) => !t.discarded && !t.active);
    btnFlushNow.textContent = tr('btnFlushNow');
    btnFlushNow.style.display = hasUndiscardedInQ ? 'inline-flex' : 'none';
    ramSummaryEl.textContent = vm.stats.discardedCount > 0 ? `(${vm.stats.discardedCount})` : '';
  }

  const emptySlot = document.getElementById('reviewEmptySlot');
  const fileAccessBtn = document.getElementById('btnFileAccessPrompt');
  if (fileAccessBtn) {
    if (vm.needsFileAccessPrompt && queue.length > 0) {
      fileAccessBtn.style.display = 'block';
      fileAccessBtn.textContent = tr('fileAccessBanner');
      fileAccessBtn.title = tr('fileAccessBannerTip');
    } else {
      fileAccessBtn.style.display = 'none';
    }
  }
  const flashcardSlot = document.getElementById('reviewFlashcardSlot');
  const listWrap = document.getElementById('reviewListWrap');
  const headerSlot = document.getElementById('reviewListHeaderSlot');
  const categoriesBox = document.getElementById('reviewCategoriesBox');
  const rowsBox = document.getElementById('reviewRowsBox');
  const footer = document.getElementById('reviewFooter');

  if (queue.length === 0) {
    emptySlot.style.display = 'block';
    emptySlot.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">${escapeHtml(tr('emptyStaleTitle'))}</div>
        <div style="font-size:12px; margin-bottom:10px;">
          ${escapeHtml(
            tr('emptyStaleDesc', {
              normal: vm.settings.normalStaleHours,
              search: vm.settings.searchStaleHours,
              groups: vm.stats.protectedGroupCount,
              pins: vm.stats.protectedSingleTabCount || 0
            })
          )}
        </div>
        <div style="display:flex; gap:6px; justify-content:center; flex-wrap:wrap;">
          <button class="tactile-btn" data-action="switch-to-cluster">${escapeHtml(tr('btnGoCluster'))}</button>
          <button class="tactile-btn btn-ai" data-action="switch-to-ai">${escapeHtml(tr('btnGoAi'))}</button>
        </div>
      </div>
    `;
    flashcardSlot.innerHTML = '';
    lastFlashcardSig = '';
    listWrap.style.display = 'none';
    categoriesBox.innerHTML = '';
    rowsBox.innerHTML = '';
    footer.style.display = 'none';
    return;
  }

  emptySlot.style.display = 'none';
  listWrap.style.display = 'flex';
  footer.style.display = 'flex';

  const focusTab = getCurrentFocusTab(queue);
  const nextTab = queue[uiState.focusIndex + 1] || queue[0] || null;
  const nextTabId = nextTab && nextTab.id !== focusTab.id ? nextTab.id : null;
  const focusCatInfo =
    focusTab && uiState.reviewViewMode === 'category'
      ? findCategoryMetaForTab(focusTab.id, categories)
      : null;

  if (focusTab) {
    const catSigPart = focusCatInfo ? `${focusCatInfo.cat.id}:${focusCatInfo.cat.title}:${focusCatInfo.posInCat}/${focusCatInfo.totalInCat}` : 'flat';
    const cardSig = `${curLang()}|${focusTab.id}|${uiState.focusIndex}|${queue.length}|${nextTabId}|${focusTab.title}|${focusTab.host}|${focusTab.idleMeta.idleText}|${focusTab.discarded}|${catSigPart}`;
    if (cardSig !== lastFlashcardSig) {
      lastFlashcardSig = cardSig;
      flashcardSlot.innerHTML = `
        <div class="flashcard-stack-wrap">
          <div class="flashcard" data-heat="${escapeHtml(focusTab.idleMeta.heatLevel)}">
            <div class="flashcard-header">
              <div class="flashcard-top-bar">
                <div class="flashcard-kicker">
                  <span class="flashcard-step-text">${escapeHtml(tr('reviewStep', { cur: uiState.focusIndex + 1, total: queue.length }))}</span>
                  ${
                    focusCatInfo
                      ? `<span class="flashcard-cat-pill" title="${escapeHtml(tr('tipCatPillProgress', { title: focusCatInfo.cat.title, pos: focusCatInfo.posInCat, total: focusCatInfo.totalInCat }))}">📂 ${escapeHtml(focusCatInfo.cat.title)} (${focusCatInfo.posInCat}/${focusCatInfo.totalInCat})</span>`
                      : ''
                  }
                </div>
                <div class="nav-mini-btns">
                  <button class="mini-btn" data-action="prev-focus" title="${escapeHtml(tr('tipPrevCard'))}">←</button>
                  <button class="mini-btn" data-action="next-focus" title="${escapeHtml(tr('tipNextCard'))}">→</button>
                </div>
              </div>
              <div class="flashcard-quick-row">
                <button class="mini-btn" data-action="focus-browser-tab" data-tab-id="${focusTab.id}" title="${escapeHtml(tr('tipPeekMainWin'))}">
                  ${escapeHtml(tr('btnPeekTab'))}
                </button>
                <button class="mini-btn" data-action="toggle-protect-tab" data-tab-id="${focusTab.id}" title="${escapeHtml(tr('tipPinForever'))}">
                  ${escapeHtml(tr('btnPinForever'))}
                </button>
              </div>
            </div>

            <div class="flashcard-title-row">
              ${renderFaviconHtml(focusTab)}
              <div class="flashcard-title" data-action="focus-browser-tab" data-tab-id="${focusTab.id}" title="${escapeHtml(focusTab.title)}">
                ${escapeHtml(focusTab.title)}
              </div>
            </div>

            <div class="flashcard-meta">
              <span class="idle-badge" data-heat="${escapeHtml(focusTab.idleMeta.heatLevel)}">
                ${escapeHtml(tr('idleUnseen', { time: focusTab.idleMeta.idleText }))}
              </span>
              <span class="domain-chip" title="${escapeHtml(focusTab.url)}">${escapeHtml(focusTab.host)}</span>
              ${focusTab.idleMeta.isSearch ? `<span class="tag-mini search-tag">${escapeHtml(tr('tagSearchPage'))}</span>` : ''}
              ${focusTab.discarded ? `<span class="tag-mini sleep-tag">${escapeHtml(tr('tagInDisk'))}</span>` : `<span class="tag-mini">${escapeHtml(tr('tagInRam'))}</span>`}
            </div>

            <div class="review-actions-grid">
              <button class="tactile-btn btn-danger" data-action="review-close" data-tab-id="${focusTab.id}" data-next-id="${nextTabId ?? ''}" title="${escapeHtml(tr('tipActClose'))}">
                <span class="keycap">X</span>
                <span class="btn-label-full">${escapeHtml(tr('actCloseFull'))}</span>
                <span class="btn-label-short">${escapeHtml(tr('actCloseShort'))}</span>
              </button>
              <button class="tactile-btn btn-stash" data-action="review-stash" data-tab-id="${focusTab.id}" data-next-id="${nextTabId ?? ''}" title="${escapeHtml(tr('tipActStash'))}">
                <span class="keycap">S</span>
                <span class="btn-label-full">${escapeHtml(tr('actStashFull'))}</span>
                <span class="btn-label-short">${escapeHtml(tr('actStashShort'))}</span>
              </button>
              <button class="tactile-btn btn-keep" data-action="review-keep" data-tab-id="${focusTab.id}" data-next-id="${nextTabId ?? ''}" title="${escapeHtml(tr('tipActKeep'))}">
                <span class="keycap">D</span>
                <span class="btn-label-full">${escapeHtml(tr('actKeepFull'))}</span>
                <span class="btn-label-short">${escapeHtml(tr('actKeepShort'))}</span>
              </button>
            </div>
          </div>
        </div>
      `;
      attachFaviconFallbacksIn(flashcardSlot);
    }
  }

  const allSelected = queue.length > 0 && uiState.selectedReviewIds.size === queue.length;
  const isCategoryMode = uiState.reviewViewMode === 'category' && categories.length > 0;

  headerSlot.className = 'q-view-toolbar';
  headerSlot.innerHTML = `
    <div class="q-view-toolbar-row">
      <div class="view-mode-switch" role="group">
        <button
          type="button"
          class="view-mode-pill${uiState.reviewViewMode === 'category' ? ' active' : ''}"
          data-action="set-review-view-mode"
          data-mode="category"
          title="${escapeHtml(tr('tipModeCategory'))}"
        >
          ${escapeHtml(tr('modeCategory', { count: categories.length }))}
        </button>
        <button
          type="button"
          class="view-mode-pill${uiState.reviewViewMode === 'time' ? ' active' : ''}"
          data-action="set-review-view-mode"
          data-mode="time"
          title="${escapeHtml(tr('tipModeTime'))}"
        >
          ${escapeHtml(tr('modeTime', { count: queue.length }))}
        </button>
      </div>

      <div style="display:flex; gap:5px; align-items:center;">
        <button
          type="button"
          class="mini-btn"
          data-action="run-quarantine-ai-cluster"
          ${uiState.quarantineAiLoading ? 'disabled' : ''}
          title="${escapeHtml(tr('tipAiSubdivide'))}"
        >
          ${escapeHtml(uiState.quarantineAiLoading ? tr('btnAiSubdividing') : tr('btnAiSubdivide'))}
        </button>
        <button
          type="button"
          class="mini-btn"
          data-action="reorder-quarantine-bar"
          title="${escapeHtml(tr('tipSortBar'))}"
        >
          ${escapeHtml(tr('btnSortBar'))}
        </button>
        <button type="button" class="mini-btn" data-action="toggle-select-all">
          ${escapeHtml(allSelected ? tr('btnUnselectAll') : tr('btnSelectAll'))}
        </button>
      </div>
    </div>
  `;

  if (isCategoryMode) {
    categoriesBox.style.display = 'flex';
    rowsBox.style.display = 'none';
    const effectiveIndexByTabId = new Map(queue.map((t, i) => [t.id, i]));
    renderQuarantineCategories(categoriesBox, categories, effectiveIndexByTabId, focusTab?.id ?? null);
  } else {
    categoriesBox.style.display = 'none';
    rowsBox.style.display = 'block';
    patchReviewRows(rowsBox, queue, focusTab?.id ?? null);
  }

  const selCount = uiState.selectedReviewIds.size;
  const keepBtn = document.getElementById('btnBatchKeepSelected');
  const closeBtn = document.getElementById('btnBatchCloseSelected');
  const stashBtn = document.getElementById('btnBatchStashSelected');
  if (selCount > 0) {
    if (keepBtn) keepBtn.textContent = tr('footerKeepSel', { count: selCount });
    stashBtn.textContent = tr('footerStashSel', { count: selCount });
    closeBtn.textContent = tr('footerCloseSel', { count: selCount });
  } else {
    if (keepBtn) keepBtn.textContent = tr('footerKeepAll');
    stashBtn.textContent = tr('footerStashAll');
    closeBtn.textContent = tr('footerCloseAll', { count: queue.length });
  }
}

/* ==================== 页签 2 渲染：全部标签与相似归类 ==================== */

function renderClusterCardHtml(cluster, isAi = false) {
  const previewRows = cluster.tabs
    .slice(0, 4)
    .map(
      (t) => `
      <div class="cluster-preview-item" title="${escapeHtml(t.title)}">
        ${renderFaviconHtml(t)}
        <span style="overflow:hidden; text-overflow:ellipsis;">${escapeHtml(t.title)}</span>
      </div>
    `
    )
    .join('');
  const extraCount = cluster.tabs.length - 4;
  const tabIdsAttr = cluster.tabIds.join(',');

  return `
    <div class="cluster-card ${isAi ? 'ai-cluster' : ''}">
      <div class="cluster-head">
        <div style="min-width:0; flex:1;">
          <div style="display:flex; align-items:center; gap:5px; margin-bottom:3px;">
            <span class="cluster-badge">${escapeHtml(cluster.categoryBadge || tr('badgeSimilarTopic'))}</span>
            <span style="font-size:11px; color:var(--text-muted);">${escapeHtml(tr('clusterPagesMeta', { count: cluster.tabs.length, hosts: cluster.hostsSummary || '' }))}</span>
          </div>
          <div style="display:flex; align-items:center; gap:5px;">
            <input
              type="text"
              class="cluster-title-input"
              value="${escapeHtml(cluster.suggestedTitle)}"
              style="font-weight:700; font-size:13px; border:1px dashed var(--border-subtle); border-radius:5px; padding:2px 6px; background:var(--bg-input); width:100%;"
              title="${escapeHtml(tr('tipEditClusterTitle'))}"
            />
          </div>
          ${cluster.reason ? `<div style="font-size:11px; color:var(--text-secondary); margin-top:3px;">${escapeHtml(cluster.reason)}</div>` : ''}
        </div>
      </div>

      <div class="cluster-preview-list">
        ${previewRows}
        ${extraCount > 0 ? `<div style="font-size:11px; color:var(--text-muted);">${escapeHtml(tr('clusterMorePages', { count: cluster.tabs.length }))}</div>` : ''}
      </div>

      <div style="display:flex; gap:6px;">
        <button
          class="tactile-btn ${isAi ? 'btn-ai' : 'btn-primary'}"
          style="flex:1.2;"
          data-action="apply-cluster-group"
          data-tab-ids="${tabIdsAttr}"
          data-existing-group-id="${cluster.existingGroupId || ''}"
          data-color="${escapeHtml(cluster.color || 'blue')}"
        >
          ${escapeHtml(cluster.existingGroupId ? tr('btnJoinGroup', { title: cluster.matchExistingGroup }) : tr('btnPackGroup'))}
        </button>
        <button class="tactile-btn btn-stash" style="flex:1;" data-action="cluster-stash" data-tab-ids="${tabIdsAttr}">
          ${escapeHtml(tr('btnClusterStash'))}
        </button>
        <button class="icon-btn" data-action="cluster-close" data-tab-ids="${tabIdsAttr}" title="${escapeHtml(tr('tipClusterClose'))}">
          ✕
        </button>
      </div>
    </div>
  `;
}

function renderClusterPane() {
  const vm = uiState.vm;
  if (!vm) return;

  const container = document.getElementById('clusterContentContainer');
  const q = uiState.tabSearchQuery.trim().toLowerCase();

  const btnAi = document.getElementById('btnAiCluster');
  if (btnAi) {
    btnAi.disabled = uiState.aiLoading;
    btnAi.textContent = uiState.aiLoading ? tr('btnAiClustering') : tr('btnAiCluster');
  }

  const parts = [];

  const matchedOtherWinTabs = (vm.otherWindowTabs || []).filter(
    (t) =>
      !q ||
      t.title.toLowerCase().includes(q) ||
      t.host.toLowerCase().includes(q) ||
      (t.groupTitle && t.groupTitle.toLowerCase().includes(q))
  );

  const renderOtherWindowsSection = () => {
    if (matchedOtherWinTabs.length === 0) return '';
    const extRows = matchedOtherWinTabs
      .slice(0, q ? 40 : 20)
      .map(
        (t) => `
        <div class="tab-row" data-heat="${escapeHtml(t.heatLevel || 'warm')}">
          ${renderFaviconHtml(t)}
          <div class="row-main" data-action="switch-ext-tab" data-tab-id="${t.id}" data-target-win-id="${t.windowId}" title="${escapeHtml(t.url)}">
            <div class="row-title">${escapeHtml(t.title)}</div>
            <div class="row-sub">
              <span class="tag-mini">🪟 #${t.windowNumber || 2}${t.groupTitle ? ` · ${escapeHtml(t.groupTitle)}` : ''}</span>
              <span class="domain-chip">${escapeHtml(t.host)}</span>
            </div>
          </div>
          <div class="row-right">
            <span class="idle-badge" data-heat="${escapeHtml(t.heatLevel || 'warm')}">${escapeHtml(t.compactIdleText || '')}</span>
            <div class="row-hover-actions">
              <button class="mini-btn" data-action="switch-ext-tab" data-tab-id="${t.id}" data-target-win-id="${t.windowId}">${escapeHtml(tr('btnSwitchWinTab'))}</button>
              <button class="mini-btn" data-action="pull-ext-tab" data-tab-id="${t.id}">${escapeHtml(tr('btnPullWinTab'))}</button>
            </div>
          </div>
        </div>
      `
      )
      .join('');
    return `
      <div class="section-header">
        <div class="section-title">${escapeHtml(tr('secOtherWindows', { count: matchedOtherWinTabs.length }))}</div>
      </div>
      <div class="tab-list-card">${extRows}</div>
    `;
  };

  // 搜索时优先在顶部一并呈现其他浏览器窗口中命中的标签页
  if (q && matchedOtherWinTabs.length > 0) {
    parts.push(renderOtherWindowsSection());
  }

  if (!q && vm.recentAutoJoinLogs?.length > 0) {
    const latest = vm.recentAutoJoinLogs[0];
    parts.push(`
      <div class="cluster-card" style="background:var(--accent-keep-soft); padding:7px 10px;">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; font-size:11.5px;">
          <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
            ${tr('autoJoinBanner', { title: escapeHtml(latest.title), group: escapeHtml(latest.groupTitle) })}
          </span>
          <div style="display:flex; gap:4px; flex-shrink:0;">
            <button class="mini-btn" data-action="undo-auto-join" data-log-id="${escapeHtml(latest.id)}">${escapeHtml(tr('btnUndoShort'))}</button>
            <button class="mini-btn" data-action="dismiss-auto-join">✕</button>
          </div>
        </div>
      </div>
    `);
  }

  if (!q && vm.existingGroupSuggestions?.length > 0) {
    for (const sug of vm.existingGroupSuggestions) {
      const ids = sug.tabs.map((t) => t.id).join(',');
      parts.push(`
        <div class="cluster-card">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
            <div>
              <div style="font-weight:700; font-size:12.5px;">
                ${escapeHtml(tr('sugJoinTitle', { count: sug.tabs.length, group: sug.groupTitle }))}
              </div>
              <div style="font-size:11px; color:var(--text-muted);">${escapeHtml(tr('sugJoinReason', { reason: sug.reason }))}</div>
            </div>
            <button class="tactile-btn btn-primary" data-action="join-existing-group" data-group-id="${sug.groupId}" data-tab-ids="${ids}">
              ${escapeHtml(tr('btnJoinShort'))}
            </button>
          </div>
        </div>
      `);
    }
  }

  const allClusters = [...(vm.aiClusters || []), ...(vm.localClusters || [])];
  if (!q && allClusters.length > 0) {
    parts.push(`
      <div class="section-header">
        <div class="section-title">${escapeHtml(tr('secClusterSug', { count: allClusters.length }))}</div>
      </div>
    `);
    for (const c of allClusters) {
      parts.push(renderClusterCardHtml(c, c.source === 'ai'));
    }
  }

  const filteredGroups = (vm.protectedGroups || []).filter((g) => {
    if (!q) return true;
    if (g.title.toLowerCase().includes(q)) return true;
    return g.tabs.some((t) => t.title.toLowerCase().includes(q) || t.host.toLowerCase().includes(q));
  });

  parts.push(`
    <div class="section-header">
      <div class="section-title">
        <span>${escapeHtml(tr('secProtectedGroups', { count: filteredGroups.length }))}</span>
      </div>
      <span style="font-size:11px; color:var(--accent-keep); font-weight:600;">${escapeHtml(tr('secNoAutoQuarantine'))}</span>
    </div>
  `);

  if (filteredGroups.length > 0) {
    const pillsHtml = filteredGroups
      .map((g) => {
        const swatch = TAB_GROUP_COLORS[g.color]?.hex || '#78756E';
        const isExpanded = uiState.expandedProtectedGroupId === g.id || Boolean(q);
        return `
          <button
            class="notebook-group-pill"
            data-action="toggle-protected-group"
            data-group-id="${g.id}"
            style="${isExpanded ? 'border-color:var(--accent-primary); background:var(--accent-primary-soft);' : ''}"
            title="${escapeHtml(tr('tipGroupPillExpand', { count: g.tabCount, idle: g.oldestIdleText }))}"
          >
            <span class="group-dot" style="background:${swatch}"></span>
            <span>${escapeHtml(g.title)}</span>
            <span class="group-idle-hint">${escapeHtml(tr('groupPillHint', { count: g.tabCount, idle: g.oldestCompactIdle }))}</span>
          </button>
        `;
      })
      .join('');

    parts.push(`<div class="protected-groups-grid">${pillsHtml}</div>`);

    const groupsToShow = q
      ? filteredGroups.filter((g) => g.tabs.length > 0)
      : filteredGroups.filter((g) => g.id === uiState.expandedProtectedGroupId);

    for (const grp of groupsToShow) {
      const memberTabs = q
        ? grp.tabs.filter((t) => grp.title.toLowerCase().includes(q) || t.title.toLowerCase().includes(q) || t.host.toLowerCase().includes(q))
        : grp.tabs;
      if (memberTabs.length === 0) continue;

      const memberRows = memberTabs
        .map(
          (t) => `
          <div class="tab-row" data-heat="${escapeHtml(t.idleMeta.heatLevel)}">
            ${renderFaviconHtml(t)}
            <div class="row-main" data-action="activate-normal-tab" data-tab-id="${t.id}" title="${escapeHtml(t.url)}">
              <div class="row-title">${escapeHtml(t.title)}</div>
              <div class="row-sub">
                <span>[${escapeHtml(grp.title)}]</span>
                <span class="domain-chip">${escapeHtml(t.host)}</span>
              </div>
            </div>
            <div class="row-right">
              <span class="idle-badge" data-heat="${escapeHtml(t.idleMeta.heatLevel)}">${escapeHtml(t.idleMeta.compactIdleText || t.idleMeta.idleText)}</span>
              <div class="row-hover-actions">
                <button class="row-action-icon danger" data-action="single-close" data-tab-id="${t.id}" title="${escapeHtml(tr('tipSingleClose'))}">✕</button>
              </div>
            </div>
          </div>
        `
        )
        .join('');

      parts.push(`
        <div class="tab-list-card">
          <div style="padding:6px 10px; background:var(--bg-card-muted); font-size:11.5px; font-weight:700; border-bottom:1px solid var(--border-subtle); display:flex; justify-content:space-between;">
            <span>${escapeHtml(tr('grpHeaderPages', { title: grp.title, count: memberTabs.length }))}</span>
            <span style="color:var(--text-muted); font-weight:500;">${escapeHtml(tr('grpHeaderOldest', { time: grp.oldestIdleText }))}</span>
          </div>
          ${memberRows}
        </div>
      `);
    }
  } else {
    parts.push(`<div style="font-size:12px; color:var(--text-muted);">${escapeHtml(tr('noMatchedGroups'))}</div>`);
  }

  const filteredUngrouped = (vm.ungroupedTabs || []).filter(
    (t) => !q || t.title.toLowerCase().includes(q) || t.host.toLowerCase().includes(q)
  );

  parts.push(`
    <div class="section-header">
      <div class="section-title">${escapeHtml(tr('secUngrouped', { count: filteredUngrouped.length }))}</div>
      <span style="font-size:11px; color:var(--text-muted);">${escapeHtml(tr('secUngroupedHint'))}</span>
    </div>
  `);

  if (filteredUngrouped.length > 0) {
    const looseRows = filteredUngrouped
      .map((t) => {
        const isProtected = Boolean(t.isUrlProtected || t.idleMeta?.isUrlProtected);
        const isExempt = Boolean(t.isDomainExempt || t.idleMeta?.isDomainExempt);
        return `
          <div class="tab-row" data-heat="${escapeHtml(t.idleMeta.heatLevel)}">
            ${renderFaviconHtml(t)}
            <div class="row-main" data-action="activate-normal-tab" data-tab-id="${t.id}" title="${escapeHtml(t.url)}">
              <div class="row-title">${escapeHtml(t.title)}</div>
              <div class="row-sub">
                <span class="domain-chip">${escapeHtml(t.host)}</span>
                ${isProtected ? `<span class="tag-mini" style="background:var(--accent-keep-soft); color:var(--accent-keep); border-color:var(--accent-keep);">${escapeHtml(tr('tagPinProtected'))}</span>` : ''}
                ${isExempt ? `<span class="tag-mini" style="background:var(--accent-keep-soft); color:var(--accent-keep); border-color:var(--accent-keep);">${escapeHtml(tr('tagExemptDomain'))}</span>` : ''}
                ${t.idleMeta.isSearch ? `<span class="tag-mini search-tag">${escapeHtml(tr('tagSearchShort'))}</span>` : ''}
                ${t.discarded ? `<span class="tag-mini sleep-tag">${escapeHtml(tr('tagSleepShort'))}</span>` : ''}
              </div>
            </div>
            <div class="row-right">
              <span class="idle-badge" data-heat="${escapeHtml(t.idleMeta.heatLevel)}">${escapeHtml(t.idleMeta.compactIdleText || t.idleMeta.idleText)}</span>
              <div class="row-hover-actions">
                <button
                  class="row-action-icon ${isProtected ? 'pin-protected' : ''}"
                  data-action="toggle-protect-tab"
                  data-tab-id="${t.id}"
                  title="${escapeHtml(isProtected ? tr('tipPinOn') : tr('tipPinOff'))}"
                >📌</button>
                <button class="row-action-icon" data-action="single-stash" data-tab-id="${t.id}" title="${escapeHtml(tr('tipSingleStash'))}">📎</button>
                <button class="row-action-icon danger" data-action="single-close" data-tab-id="${t.id}" title="${escapeHtml(tr('tipSingleClose'))}">✕</button>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
    parts.push(`<div class="tab-list-card">${looseRows}</div>`);
  } else {
    parts.push(`<div class="empty-state" style="padding:14px;">${escapeHtml(tr('emptyUngrouped'))}</div>`);
  }

  // 非搜索状态下在底部展示其他窗口标签概览
  if (!q && matchedOtherWinTabs.length > 0) {
    parts.push(renderOtherWindowsSection());
  }

  container.innerHTML = parts.join('');
  attachFaviconFallbacksIn(container);
}

/* ==================== 页签 3 渲染：🤖 AI 提问卡、审批单（支持原地对话改方案）、7天撤销账本与 Markdown 历史 ==================== */

function getCheckedSetForPlan(plan) {
  if (!uiState.approvalChecksByPlan.has(plan.planId)) {
    uiState.approvalChecksByPlan.set(
      plan.planId,
      new Set(plan.items.filter((i) => i.checked !== false).map((i) => i.itemId))
    );
  }
  return uiState.approvalChecksByPlan.get(plan.planId);
}

function getOrCreateQuestionDraft(qCard) {
  if (!uiState.questionDrafts.has(qCard.questionId)) {
    const selectedByQ = new Map();
    const customByQ = new Map();
    for (const q of qCard.questions || []) {
      const defSet = new Set();
      if (Array.isArray(q.options) && q.options.length > 0) {
        const rec = q.options.find((o) => o.startsWith('(推荐)') || o.startsWith('(Recommended)')) || q.options[0];
        defSet.add(rec);
      }
      selectedByQ.set(q.id, defSet);
      customByQ.set(q.id, '');
    }
    uiState.questionDrafts.set(qCard.questionId, {
      selectedByQ,
      customByQ,
      extraNote: ''
    });
  }
  return uiState.questionDrafts.get(qCard.questionId);
}

function renderQuestionCardsHtml(pendingQuestions) {
  if (!pendingQuestions || pendingQuestions.length === 0) return '';

  return pendingQuestions
    .map((qCard) => {
      const draft = getOrCreateQuestionDraft(qCard);
      const isSubmitting = uiState.answeringQuestionId === qCard.questionId;

      const questionsHtml = (qCard.questions || [])
        .map((q, qIdx) => {
          const selSet = draft.selectedByQ.get(q.id) || new Set();
          const customVal = draft.customByQ.get(q.id) || '';
          const inputType = q.multiSelect ? 'checkbox' : 'radio';

          const optsHtml = (q.options || [])
            .map((optText, optIdx) => {
              const checked = selSet.has(optText);
              return `
                <label class="q-opt-label ${checked ? 'selected' : ''}">
                  <input
                    type="${inputType}"
                    name="q_${escapeHtml(qCard.questionId)}_${escapeHtml(q.id)}"
                    style="margin-top:2px;"
                    data-action="select-q-option"
                    data-question-card-id="${escapeHtml(qCard.questionId)}"
                    data-qid="${escapeHtml(q.id)}"
                    data-multi="${q.multiSelect ? '1' : '0'}"
                    data-opt-idx="${optIdx}"
                    ${checked ? 'checked' : ''}
                  />
                  <span>${escapeHtml(optText)}</span>
                </label>
              `;
            })
            .join('');

          return `
            <div class="q-block">
              <div class="q-title">
                ${qIdx + 1}. ${escapeHtml(q.question)}
                ${q.multiSelect ? `<span style="font-weight:500; font-size:11px; color:var(--text-muted);">${escapeHtml(tr('qMultiHint'))}</span>` : ''}
              </div>
              ${optsHtml}
              <input
                type="text"
                class="q-custom-input"
                data-q-custom-card="${escapeHtml(qCard.questionId)}"
                data-q-custom-id="${escapeHtml(q.id)}"
                value="${escapeHtml(customVal)}"
                placeholder="${escapeHtml(tr('qCustomPlaceholder'))}"
              />
            </div>
          `;
        })
        .join('');

      return `
        <div class="question-card">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
            <span class="cluster-badge">${escapeHtml(tr('qBadge'))}</span>
            <button
              type="button"
              class="mini-btn"
              data-action="dismiss-ai-question"
              data-question-card-id="${escapeHtml(qCard.questionId)}"
            >${escapeHtml(tr('btnCancelShort'))}</button>
          </div>

          <div class="md-prose">
            ${renderMarkdown(qCard.contextSummary)}
          </div>

          ${questionsHtml}

          <div style="display:flex; gap:6px;">
            <button
              type="button"
              class="tactile-btn btn-primary"
              style="flex:1;"
              data-action="submit-ai-question"
              data-question-card-id="${escapeHtml(qCard.questionId)}"
              ${isSubmitting ? 'disabled' : ''}
            >
              ${escapeHtml(isSubmitting ? tr('qSubmitting') : tr('qSubmitBtn'))}
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderApprovalCardsHtml(plans) {
  if (!plans || plans.length === 0) return '';
  return plans
    .map((plan) => {
      const checkedSet = getCheckedSetForPlan(plan);
      const selectedCount = checkedSet.size;
      const allChecked = selectedCount === plan.items.length;
      const selectedHasDanger = plan.items.some(
        (i) => checkedSet.has(i.itemId) && i.riskLevel === 'danger'
      );
      const revDraft = uiState.planRevisionDrafts.get(plan.planId) || '';
      const isRevising = uiState.revisingPlanId === plan.planId;

      const sourceBadge =
        plan.source === 'external-mcp'
          ? `<span class="cluster-badge" style="background:var(--accent-ai); color:#fff;">${escapeHtml(tr('planMcpBadge'))}</span>`
          : `<span class="cluster-badge">${escapeHtml(tr('planAiBadge'))}</span>`;

      const riskBadges = [
        plan.dangerCount > 0
          ? `<span class="action-pill danger">${escapeHtml(tr('planDangerBadge', { count: plan.dangerCount }))}</span>`
          : '',
        plan.crossGroupCount > 0
          ? `<span class="tag-mini" style="border-color:var(--accent-warn);">${escapeHtml(tr('planCrossBadge', { count: plan.crossGroupCount }))}</span>`
          : ''
      ]
        .filter(Boolean)
        .join(' ');

      const itemRowsHtml = plan.items
        .map((item) => {
          const isChecked = checkedSet.has(item.itemId);
          const rowRiskClass =
            item.riskLevel === 'danger'
              ? 'risk-danger'
              : item.riskLevel === 'cross-group'
                ? 'risk-cross'
                : '';
          const actionClass = item.riskLevel === 'danger' ? 'action-pill danger' : 'action-pill';

          return `
            <label class="approval-item-row ${rowRiskClass}" style="cursor:pointer;">
              <input
                type="checkbox"
                class="row-check"
                style="margin-top:2px;"
                data-action="toggle-approval-item"
                data-plan-id="${escapeHtml(plan.planId)}"
                data-item-id="${escapeHtml(item.itemId)}"
                ${isChecked ? 'checked' : ''}
              />
              ${renderFaviconHtml(item)}
              <div style="min-width:0; flex:1;">
                <div style="font-weight:600; word-break:break-word; line-height:1.3;">${escapeHtml(item.title)}</div>
                <div style="display:flex; flex-wrap:wrap; align-items:center; gap:4px; margin-top:3px; font-size:10.5px;">
                  <span class="tag-mini">${escapeHtml(item.originLabel)}</span>
                  <span>→</span>
                  <span class="${actionClass}">${escapeHtml(item.actionLabel)}</span>
                  <span class="domain-chip">${escapeHtml(item.host)}</span>
                </div>
              </div>
            </label>
          `;
        })
        .join('');

      return `
        <div class="approval-card ${selectedHasDanger ? 'has-danger' : ''}">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap;">
            <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
              ${sourceBadge}
              ${riskBadges}
            </div>
            <button
              type="button"
              class="mini-btn"
              data-action="toggle-approval-all"
              data-plan-id="${escapeHtml(plan.planId)}"
            >
              ${escapeHtml(allChecked ? tr('btnUnselectAll') : tr('btnSelectAll'))}
            </button>
          </div>

          <div class="md-prose">
            ${renderMarkdown(plan.summaryText)}
          </div>

          <div class="approval-items-box">
            ${itemRowsHtml}
          </div>

          <div class="plan-revise-box">
            <div style="font-size:11px; font-weight:700; color:var(--text-secondary);">
              ${escapeHtml(tr('planReviseHint'))}
            </div>
            <div style="display:flex; gap:5px;">
              <input
                type="text"
                class="text-input"
                style="flex:1; min-width:0; height:30px; font-size:12px; padding:0 8px; border:1px solid var(--border-ink); border-radius:6px; background:var(--bg-input);"
                data-revise-input-plan="${escapeHtml(plan.planId)}"
                value="${escapeHtml(revDraft)}"
                placeholder="${escapeHtml(tr('planRevisePlaceholder'))}"
                ${isRevising ? 'disabled' : ''}
              />
              <button
                type="button"
                class="tactile-btn btn-primary"
                style="padding:0 10px; height:30px; flex-shrink:0;"
                data-action="revise-ai-plan"
                data-plan-id="${escapeHtml(plan.planId)}"
                ${isRevising ? 'disabled' : ''}
              >
                ${escapeHtml(isRevising ? tr('btnRevising') : tr('btnRevise'))}
              </button>
            </div>
          </div>

          <div style="display:flex; gap:6px;">
            <button
              type="button"
              class="tactile-btn ${selectedHasDanger ? 'btn-danger' : 'btn-keep'}"
              style="flex:1.4;"
              data-action="approve-ai-plan"
              data-plan-id="${escapeHtml(plan.planId)}"
              ${selectedCount === 0 || isRevising ? 'disabled' : ''}
            >
              ${escapeHtml(tr('btnApprovePlan', { sel: selectedCount, total: plan.items.length }))}
            </button>
            <button
              type="button"
              class="tactile-btn"
              style="flex:0.8;"
              data-action="reject-ai-plan"
              data-plan-id="${escapeHtml(plan.planId)}"
              ${isRevising ? 'disabled' : ''}
            >
              ${escapeHtml(tr('btnCancelShort'))}
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderAiSecondaryView(vm) {
  const headerEl = document.getElementById('aiSubviewHeader');
  const bodyEl = document.getElementById('aiSubviewBody');
  if (!headerEl || !bodyEl) return;

  if (uiState.aiSubView === 'undo') {
    const allLedger = vm.operationLedger || [];
    const retentionDays = vm.settings?.undoRetentionDays || 7;
    const filteredLedger = allLedger.filter((entry) => {
      if (uiState.ledgerFilter === 'ai') return entry.category === 'ai' || entry.category === 'mcp';
      if (uiState.ledgerFilter === 'manual') return entry.category === 'manual';
      return true;
    });

    headerEl.innerHTML = `
      <div style="display:flex; align-items:center; gap:7px;">
        <button type="button" class="ai-back-btn" data-action="back-to-ai-chat">${escapeHtml(tr('aiBackToChat'))}</button>
        <span style="font-weight:700; font-size:12.5px;">${escapeHtml(tr('aiUndoTitle', { days: retentionDays }))}</span>
      </div>
      <div class="ledger-filter-row">
        <button type="button" class="filter-pill ${uiState.ledgerFilter === 'all' ? 'active' : ''}" data-action="set-ledger-filter" data-filter="all">${escapeHtml(tr('filterAll', { count: allLedger.length }))}</button>
        <button type="button" class="filter-pill ${uiState.ledgerFilter === 'ai' ? 'active' : ''}" data-action="set-ledger-filter" data-filter="ai">${escapeHtml(tr('filterAi'))}</button>
        <button type="button" class="filter-pill ${uiState.ledgerFilter === 'manual' ? 'active' : ''}" data-action="set-ledger-filter" data-filter="manual">${escapeHtml(tr('filterManual'))}</button>
      </div>
    `;

    if (filteredLedger.length === 0) {
      bodyEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-title">${escapeHtml(tr('undoEmptyTitle'))}</div>
          <div style="font-size:12px;">${escapeHtml(tr('undoEmptyDesc', { days: retentionDays }))}</div>
        </div>
      `;
    } else {
      const ledgerRows = filteredLedger
        .slice(0, 50)
        .map((entry) => {
          const catBadge =
            entry.category === 'mcp'
              ? '<span class="tag-mini" style="background:var(--accent-ai-soft); color:var(--accent-ai);">🔌 MCP</span>'
              : entry.category === 'ai'
                ? '<span class="tag-mini" style="background:var(--accent-primary-soft); color:var(--accent-primary);">🤖 AI</span>'
                : `<span class="tag-mini">${escapeHtml(tr('tagHandManual'))}</span>`;

          const actionBtn = entry.undone
            ? `<span class="tag-mini" style="color:var(--text-muted);">${escapeHtml(tr('tagUndone'))}</span>`
            : `<button type="button" class="mini-btn" style="font-weight:700;" data-action="undo-op-entry" data-op-id="${escapeHtml(entry.opId)}">${escapeHtml(tr('aiBtnUndo'))}</button>`;

          return `
            <div class="tab-row" style="padding:8px 10px;" data-heat="${entry.undone ? 'fresh' : 'warm'}">
              <div style="min-width:0; flex:1;">
                <div style="display:flex; align-items:center; gap:5px; font-size:12px; font-weight:600;">
                  ${catBadge}
                  <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; ${entry.undone ? 'text-decoration:line-through; color:var(--text-muted);' : ''}" title="${escapeHtml(entry.actionTitle)}">
                    ${escapeHtml(entry.actionTitle)}
                  </span>
                </div>
                <div style="font-size:10.5px; color:var(--text-muted); margin-top:2px;">
                  ${escapeHtml(tr('ledgerImpactMeta', { time: formatTimeHHMM(entry.timestamp), count: entry.itemCount || 1 }))}
                </div>
              </div>
              ${actionBtn}
            </div>
          `;
        })
        .join('');
      bodyEl.innerHTML = `<div class="tab-list-card">${ledgerRows}</div>`;
    }
    return;
  }

  // 二级视图：AI 历史检索与对话记录
  const logs = vm.aiHistoryLogs || [];
  headerEl.innerHTML = `
    <div style="display:flex; align-items:center; gap:7px;">
      <button type="button" class="ai-back-btn" data-action="back-to-ai-chat">${escapeHtml(tr('aiBackToChat'))}</button>
      <span style="font-weight:700; font-size:12.5px;">${escapeHtml(tr('aiHistoryTitle', { count: logs.length }))}</span>
    </div>
    ${logs.length > 0 ? `<button type="button" class="mini-btn" data-action="clear-ai-history">${escapeHtml(tr('btnClearHistory'))}</button>` : ''}
  `;

  if (logs.length === 0) {
    bodyEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">${escapeHtml(tr('histEmptyTitle'))}</div>
        <div style="font-size:12px;">${escapeHtml(tr('histEmptyDesc'))}</div>
      </div>
    `;
  } else {
    bodyEl.innerHTML = logs
      .slice(0, 20)
      .map((h) => {
        const traceHtml =
          Array.isArray(h.readTrace) && h.readTrace.length > 0
            ? `<div style="font-size:10.5px; color:var(--text-muted); margin-top:6px; padding-top:5px; border-top:1px dashed var(--border-subtle);">🔍 ${h.readTrace.map((r) => escapeHtml(r.summary)).join(' · ')}</div>`
            : '';
        return `
          <div class="stash-card" style="padding:9px 10px;">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; font-size:11px; color:var(--text-muted); margin-bottom:4px;">
              <span style="word-break:break-word;"><strong>${escapeHtml(tr('histPromptPrefix'))}</strong>${escapeHtml(String(h.prompt || ''))}</span>
              <span style="flex-shrink:0;">${formatTimeHHMM(h.timestamp)}</span>
            </div>
            <div class="md-prose">${renderMarkdown(h.summary || '')}</div>
            ${traceHtml}
          </div>
        `;
      })
      .join('');
  }
}

function renderAiPane() {
  const vm = uiState.vm;
  if (!vm) return;

  const pendingQs = vm.pendingQuestions || [];
  const plans = vm.pendingApprovals || [];

  // 若收到了新的待回答问题或外部 MCP 审批单，自动回到主对话舞台展示
  if ((pendingQs.length > 0 || plans.length > 0) && uiState.aiSubView !== 'chat') {
    // 仅在外部请求刚进来时由 renderHeaderCounters 切回；若用户主动点进了二级页，保留二级页可随时返回
  }

  const primaryView = document.getElementById('aiPrimaryView');
  const secondaryView = document.getElementById('aiSecondaryView');

  if (uiState.aiSubView !== 'chat') {
    primaryView.style.display = 'none';
    secondaryView.style.display = 'flex';
    renderAiSecondaryView(vm);
    return;
  }

  primaryView.style.display = 'flex';
  secondaryView.style.display = 'none';

  // 顶部二级入口计数与状态更新
  const activeUndoCount = (vm.operationLedger || []).filter((e) => !e.undone).length;
  const undoCountPill = document.getElementById('aiUndoCountPill');
  if (undoCountPill) {
    if (activeUndoCount > 0) {
      undoCountPill.style.display = 'inline-flex';
      undoCountPill.textContent = String(activeUndoCount);
    } else {
      undoCountPill.style.display = 'none';
    }
  }

  const mcpBadgeEl = document.getElementById('mcpStatusBadge');
  if (mcpBadgeEl) {
    if (vm.mcpConnected) {
      mcpBadgeEl.textContent = '🟢 MCP';
      mcpBadgeEl.classList.add('mcp-live');
    } else {
      mcpBadgeEl.textContent = '🔌 MCP';
      mcpBadgeEl.classList.remove('mcp-live');
    }
  }

  // 底部悬浮输入舱：顶部上下文摘要 & 右下模型与发送按钮
  const ctxTextEl = document.getElementById('aiWindowContextText');
  if (ctxTextEl && vm.stats) {
    ctxTextEl.innerHTML = `<span>${tr('aiContextBar', {
      total: vm.stats.totalTabs,
      stale: vm.stats.staleReviewCount,
      groups: vm.stats.protectedGroupCount
    })}</span>`;
  }

  const aiCfg = vm.settings?.aiConfig || {};
  const modelStatusEl = document.getElementById('aiModelStatusText');
  if (modelStatusEl) {
    if (aiCfg.model) {
      const shortModel = aiCfg.model.length > 18 ? `${aiCfg.model.slice(0, 17)}…` : aiCfg.model;
      modelStatusEl.textContent = `${shortModel} · ${aiCfg.reasoningEffort || 'high'} ▾`;
    } else {
      modelStatusEl.textContent = tr('aiConfigureModel');
    }
  }

  const btnSend = document.getElementById('btnSendAiCommand');
  if (btnSend) {
    btnSend.disabled = uiState.aiCmdLoading;
    btnSend.textContent = uiState.aiCmdLoading ? `⏳ ${uiState.aiElapsedSec}s` : '↑';
  }

  // 清理已过期的草稿
  const aliveQIds = new Set(pendingQs.map((q) => q.questionId));
  for (const qid of [...uiState.questionDrafts.keys()]) {
    if (!aliveQIds.has(qid)) uiState.questionDrafts.delete(qid);
  }
  const alivePlanIds = new Set(plans.map((p) => p.planId));
  for (const pid of [...uiState.approvalChecksByPlan.keys()]) {
    if (!alivePlanIds.has(pid)) {
      uiState.approvalChecksByPlan.delete(pid);
      uiState.planRevisionDrafts.delete(pid);
    }
  }

  const leftSlot = document.getElementById('aiStageLeftSlot');
  const hasActiveContent =
    uiState.aiCmdLoading ||
    pendingQs.length > 0 ||
    plans.length > 0 ||
    Boolean(uiState.activeAiSessionTurn);

  if (leftSlot) {
    leftSlot.innerHTML = hasActiveContent
      ? `<button type="button" class="ai-nav-pill" data-action="reset-ai-stage" title="${escapeHtml(tr('tipNewChat'))}">${escapeHtml(tr('aiNewChat'))}</button>`
      : `<span style="font-size:11.8px; font-weight:700; color:var(--text-secondary); white-space:nowrap;">${escapeHtml(tr('aiHeaderTitle'))}</span>`;
  }

  // 渲染当前活跃交互流（不堆砌旧历史！）
  const streamBox = document.getElementById('aiActiveStreamContainer');
  const streamParts = [];

  if (uiState.activeAiSessionTurn?.prompt) {
    streamParts.push(`<div class="ai-user-bubble">${escapeHtml(uiState.activeAiSessionTurn.prompt)}</div>`);
  }

  if (uiState.aiCmdLoading) {
    streamParts.push(`
      <div class="ai-latest-reply-card">
        <div style="font-size:12px; color:var(--text-secondary); font-weight:600;">
          ${escapeHtml(tr('aiThinkingStream', { sec: uiState.aiElapsedSec }))}
        </div>
      </div>
    `);
  } else {
    if (pendingQs.length > 0) {
      streamParts.push(renderQuestionCardsHtml(pendingQs));
    }
    if (plans.length > 0) {
      streamParts.push(renderApprovalCardsHtml(plans));
    }
    if (pendingQs.length === 0 && plans.length === 0 && uiState.activeAiSessionTurn?.replyMarkdown) {
      const trace = uiState.activeAiSessionTurn.readTrace;
      const traceHtml =
        Array.isArray(trace) && trace.length > 0
          ? `<div style="font-size:10.5px; color:var(--text-muted); padding-top:4px; border-top:1px dashed var(--border-subtle);">🔍 ${trace.map((r) => escapeHtml(r.summary)).join(' · ')}</div>`
          : '';
      streamParts.push(`
        <div class="ai-latest-reply-card">
          <div class="md-prose">${renderMarkdown(uiState.activeAiSessionTurn.replyMarkdown)}</div>
          ${traceHtml}
        </div>
      `);
    }
  }

  streamBox.innerHTML = streamParts.join('');
  attachFaviconFallbacksIn(streamBox);

  // 空闲状态（或用户点了 + 号）展示仿 Gemini 悬浮建议气泡
  const sugStack = document.getElementById('aiSuggestionsStack');
  if (sugStack) {
    const showSuggestions = !hasActiveContent || uiState.showAiPromptsOverride;
    sugStack.style.display = showSuggestions ? 'flex' : 'none';
  }
}

/* ==================== 页签 4 渲染：暂存箱与噪音快筛 ==================== */

function renderWindowSnapshotsView(vm) {
  const container = document.getElementById('windowSnapshotsContainer');
  if (!container) return;
  const snapshots = vm.windowSnapshots || [];

  if (snapshots.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">${escapeHtml(tr('emptySnapshotsTitle'))}</div>
        <div style="font-size:12px;">${escapeHtml(tr('emptySnapshotsDesc'))}</div>
      </div>
    `;
    return;
  }

  container.innerHTML = snapshots
    .map((snap) => {
      const isExpanded = uiState.expandedSnapshotIds.has(snap.id);
      const groupPills = (snap.groups || [])
        .slice(0, 8)
        .map((g) => {
          const swatch = TAB_GROUP_COLORS[g.color]?.hex || '#78756E';
          return `<span class="tag-mini" style="gap:4px;"><span class="group-dot" style="width:7px;height:7px;background:${swatch};"></span>${escapeHtml(g.title)} (${(g.tabs || []).length})</span>`;
        })
        .join('');

      let detailsHtml = '';
      if (isExpanded) {
        const previewLines = [];
        for (const g of snap.groups || []) {
          for (const t of (g.tabs || []).slice(0, 5)) {
            previewLines.push(`<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">• [${escapeHtml(g.title)}] ${escapeHtml(t.title)}</div>`);
          }
        }
        for (const ut of (snap.ungroupedTabs || []).slice(0, 6)) {
          previewLines.push(`<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">• ${escapeHtml(ut.title)}</div>`);
        }
        detailsHtml = `
          <div style="margin-top:6px; padding:6px 8px; border-radius:6px; background:var(--bg-card-muted); font-size:11px; color:var(--text-secondary); display:flex; flex-direction:column; gap:2px; max-height:150px; overflow-y:auto;">
            ${previewLines.join('') || '<div>(Empty)</div>'}
          </div>
        `;
      }

      return `
        <div class="stash-card">
          <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:8px;">
            <div style="min-width:0; flex:1;">
              <div style="font-weight:700; font-size:12.8px; word-break:break-word;">📸 ${escapeHtml(snap.name)}</div>
              <div style="font-size:11px; color:var(--text-muted); margin-top:2px;">
                ${escapeHtml(tr('snapMetaGroupsTabs', { time: formatTimeHHMM(snap.createdAt), groups: snap.groupCount || 0, tabs: snap.tabCount || 0 }))}
              </div>
              ${groupPills ? `<div style="display:flex; flex-wrap:wrap; gap:4px; margin-top:5px;">${groupPills}</div>` : ''}
            </div>
            <button class="row-action-icon danger" data-action="delete-win-snapshot" data-snapshot-id="${escapeHtml(snap.id)}" title="${escapeHtml(tr('tipDeleteSnapshot'))}">✕</button>
          </div>

          <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:4px;">
            <button type="button" class="tactile-btn btn-primary" style="padding:4px 10px; font-size:11.5px;" data-action="restore-win-snapshot" data-snapshot-id="${escapeHtml(snap.id)}">
              ${escapeHtml(tr('btnRestoreNewWin'))}
            </button>
            <button type="button" class="mini-btn" data-action="copy-win-snapshot-md" data-snapshot-id="${escapeHtml(snap.id)}">
              ${escapeHtml(tr('btnCopyMdFull'))}
            </button>
            <button type="button" class="mini-btn" data-action="toggle-win-snapshot-detail" data-snapshot-id="${escapeHtml(snap.id)}">
              ${escapeHtml(isExpanded ? tr('btnHideDetails') : tr('btnShowDetails'))}
            </button>
          </div>
          ${detailsHtml}
        </div>
      `;
    })
    .join('');
}

function renderStashPane() {
  const vm = uiState.vm;
  if (!vm) return;

  const stashList = vm.stashItems || [];
  const snapshotsList = vm.windowSnapshots || [];

  const subLinksBtn = document.getElementById('btnStashSubLinks');
  const subSnapsBtn = document.getElementById('btnStashSubSnapshots');
  const copyMdBtn = document.getElementById('btnCopyStashMd');
  const linksSubView = document.getElementById('stashLinksSubView');
  const snapsSubView = document.getElementById('stashSnapshotsSubView');

  if (subLinksBtn) {
    subLinksBtn.textContent = tr('stashTabLinks', { count: stashList.length });
    subLinksBtn.classList.toggle('active', uiState.stashSubMode === 'links');
  }
  if (subSnapsBtn) {
    subSnapsBtn.textContent = tr('stashTabSnapshots', { count: snapshotsList.length });
    subSnapsBtn.classList.toggle('active', uiState.stashSubMode === 'snapshots');
  }
  if (copyMdBtn) {
    copyMdBtn.style.display = uiState.stashSubMode === 'links' ? 'inline-flex' : 'none';
    copyMdBtn.textContent = tr('btnCopyMd');
  }

  if (uiState.stashSubMode === 'snapshots') {
    if (linksSubView) linksSubView.style.display = 'none';
    if (snapsSubView) snapsSubView.style.display = 'flex';
    renderWindowSnapshotsView(vm);
    return;
  }

  if (linksSubView) linksSubView.style.display = 'flex';
  if (snapsSubView) snapsSubView.style.display = 'none';

  const noise = vm.noiseReport || {
    duplicateGroupCount: 0,
    duplicateTabCount: 0,
    expiredSearchCount: 0,
    totalNoiseCount: 0,
    duplicateGroups: [],
    expiredSearchTabs: []
  };

  const stickyContainer = document.getElementById('stickyNoiseContainer');
  let detailHtml = '';
  if (uiState.showNoiseDetails && noise.totalNoiseCount > 0) {
    const dupItems = (noise.duplicateGroups || [])
      .slice(0, 8)
      .map(
        (g) => `<div style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(tr('noiseDupItem', { count: g.removeTabs.length + 1, title: g.title }))}</div>`
      )
      .join('');
    const searchItems = (noise.expiredSearchTabs || [])
      .slice(0, 8)
      .map(
        (t) => `<div style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(tr('noiseSearchItem', { title: t.title }))}</div>`
      )
      .join('');
    detailHtml = `
      <div style="margin-top:8px; padding:6px 8px; border-radius:6px; background:rgba(255,255,255,0.55); font-size:11px; color:var(--text-secondary); display:flex; flex-direction:column; gap:3px;">
        ${dupItems}
        ${searchItems}
      </div>
    `;
  }

  stickyContainer.innerHTML = `
    <div class="sticky-note-card">
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:7px;">
        <div style="font-weight:700; font-size:12.5px;">
          ${escapeHtml(tr('noiseTitle', { dupGroups: noise.duplicateGroupCount, search: noise.expiredSearchCount }))}
        </div>
        ${
          noise.totalNoiseCount > 0
            ? `<button class="mini-btn" data-action="toggle-noise-details">${escapeHtml(uiState.showNoiseDetails ? tr('btnHideDetails') : tr('btnShowDetails'))}</button>`
            : ''
        }
      </div>
      <div style="display:flex; gap:6px;">
        <button class="tactile-btn btn-danger" style="flex:1.4;" data-action="quick-clean-all" ${noise.totalNoiseCount === 0 ? 'disabled' : ''}>
          ${escapeHtml(tr('btnCleanNoiseAll', { count: noise.totalNoiseCount }))}
        </button>
        <button class="tactile-btn" style="flex:1;" data-action="quick-clean-dup" ${noise.duplicateTabCount === 0 ? 'disabled' : ''}>
          ${escapeHtml(tr('btnCleanDupOnly', { count: noise.duplicateTabCount }))}
        </button>
      </div>
      ${detailHtml}
    </div>
  `;

  const stashContainer = document.getElementById('stashListContainer');
  const q = uiState.stashSearchQuery.trim().toLowerCase();
  const filteredStash = (vm.stashItems || []).filter(
    (s) =>
      !q ||
      String(s.title || '').toLowerCase().includes(q) ||
      String(s.domain || '').toLowerCase().includes(q) ||
      (s.tags || []).some((tg) => tg.toLowerCase().includes(q))
  );

  if (filteredStash.length === 0) {
    stashContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">${escapeHtml(tr('emptyStashTitle'))}</div>
        <div style="font-size:12px;">${escapeHtml(tr('emptyStashDesc'))}</div>
      </div>
    `;
    return;
  }

  const buckets = new Map([
    [tr('dateToday'), []],
    [tr('dateThisWeek'), []],
    [tr('dateEarlier'), []]
  ]);
  for (const item of filteredStash) {
    const bucket = formatRelativeDateBucket(item.savedAt);
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(item);
  }

  const sections = [];
  for (const [bucketName, items] of buckets.entries()) {
    if (items.length === 0) continue;
    sections.push(`
      <div class="section-header">
        <div class="section-title">${escapeHtml(bucketName)} (${items.length})</div>
      </div>
    `);

    for (const item of items) {
      const tagsHtml = (item.tags || [])
        .map((tg) => `<span class="tag-mini">${escapeHtml(tg)}</span>`)
        .join('');
      sections.push(`
        <div class="stash-card">
          <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:8px;">
            <div style="display:flex; align-items:flex-start; gap:7px; min-width:0; flex:1;">
              ${renderFaviconHtml({ favIconUrl: item.favIconUrl, host: item.domain, title: item.title })}
              <div style="min-width:0; flex:1;">
                <div style="font-weight:700; font-size:12.5px; word-break:break-word;">${escapeHtml(item.title)}</div>
                <div style="display:flex; flex-wrap:wrap; align-items:center; gap:5px; margin-top:3px; font-size:11px; color:var(--text-muted);">
                  <span class="domain-chip">${escapeHtml(item.domain)}</span>
                  <span>· ${formatTimeHHMM(item.savedAt)}</span>
                  ${tagsHtml}
                </div>
              </div>
            </div>
            <button class="row-action-icon danger" data-action="delete-stash" data-stash-id="${escapeHtml(item.id)}" title="${escapeHtml(tr('tipDeleteStash'))}">✕</button>
          </div>
          <div style="display:flex; gap:6px; margin-top:2px;">
            <button class="tactile-btn" style="padding:4px 10px; font-size:11.5px;" data-action="restore-stash" data-stash-id="${escapeHtml(item.id)}" data-keep="false">
              ${escapeHtml(tr('btnReopenStash'))}
            </button>
            <button class="mini-btn" data-action="restore-stash" data-stash-id="${escapeHtml(item.id)}" data-keep="true" title="${escapeHtml(tr('tipReopenKeepCopy'))}">
              ${escapeHtml(tr('btnReopenKeepCopy'))}
            </button>
          </div>
        </div>
      `);
    }
  }

  stashContainer.innerHTML = sections.join('');
  attachFaviconFallbacksIn(stashContainer);
}

/* ==================== 按需渲染调度器 ==================== */

function renderHeaderCounters() {
  const vm = uiState.vm;
  if (!vm) return;

  applyStaticChromeLabels();
  applyThemeToDom(vm.settings?.theme);

  if (vm.focusQuickSearchOnLoad) {
    vm.focusQuickSearchOnLoad = false;
    focusQuickSearchNow();
  }

  const staleCount = vm.reviewQueue?.length || 0;
  const clusterCount =
    (vm.existingGroupSuggestions?.length || 0) +
    (vm.localClusters?.length || 0) +
    (vm.aiClusters?.length || 0);
  const stashCount = (vm.stashItems?.length || 0) + (vm.windowSnapshots?.length || 0);
  const interactiveCount =
    (vm.pendingApprovals?.length || 0) + (vm.pendingQuestions?.length || 0);

  const badgeStale = document.getElementById('badgeStaleCount');
  badgeStale.textContent = String(staleCount);
  badgeStale.className = staleCount > 0 ? 'tab-count-pill' : 'tab-count-pill neutral';

  document.getElementById('badgeClusterCount').textContent = String(clusterCount || vm.stats.totalTabs);
  document.getElementById('badgeStashCount').textContent = String(stashCount);

  const badgeAi = document.getElementById('badgeAiCount');
  if (interactiveCount > 0) {
    badgeAi.style.display = 'inline-flex';
    badgeAi.textContent = String(interactiveCount);
    badgeAi.className = 'tab-count-pill ai-alert';
  } else {
    badgeAi.style.display = 'none';
  }

  const topInteractive = vm.pendingApprovals?.[0]?.planId || vm.pendingQuestions?.[0]?.questionId || null;
  if (topInteractive && topInteractive !== uiState.lastSeenTopInteractiveId) {
    uiState.lastSeenTopInteractiveId = topInteractive;
    if (vm.pendingApprovals?.[0]?.source === 'external-mcp' && uiState.activePane !== 'ai') {
      uiState.aiSubView = 'chat';
      switchTabPane('ai');
      showToast(tr('toastMcpIncoming'));
    }
  } else if (!topInteractive) {
    uiState.lastSeenTopInteractiveId = null;
  }
}

function renderActivePaneOnly() {
  const pane = uiState.activePane;
  if (pane === 'review') renderReviewPane();
  else if (pane === 'cluster') renderClusterPane();
  else if (pane === 'ai') renderAiPane();
  else if (pane === 'stash') renderStashPane();
  uiState.dirtyPanes.delete(pane);
}

function renderAll() {
  if (!uiState.vm) return;
  uiState.dirtyPanes.add('review');
  uiState.dirtyPanes.add('cluster');
  uiState.dirtyPanes.add('ai');
  uiState.dirtyPanes.add('stash');
  renderHeaderCounters();
  renderActivePaneOnly();
}

let refreshDebounceTimer = null;
let refreshRafId = 0;
let latestMutationSeq = 0;
let missedRefreshDuringMutation = false;
let lastSidepanelDecisionTs = 0;

function scheduleCoalescedRefresh(reason = '') {
  if (
    reason === 'mcp_approval_requested' ||
    reason === 'webpage_hotkey_decision' ||
    reason === 'webpage_hotkey_nav' ||
    reason === 'webpage_review_focus_synced'
  ) {
    refreshDashboard(false);
    return;
  }
  // 如果用户正在任意文本输入框打字，暂停被动外部刷新以免打断输入焦点！
  if (
    (uiState.activePane === 'ai' || uiState.activePane === 'review' || uiState.activePane === 'cluster' || uiState.activePane === 'stash') &&
    isEditableInputFocused(document.activeElement)
  ) {
    return;
  }
  if (uiState.inflightMutations > 0) {
    missedRefreshDuringMutation = true;
    return;
  }
  if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer);
  refreshDebounceTimer = setTimeout(() => {
    refreshDebounceTimer = null;
    if (uiState.inflightMutations > 0) {
      missedRefreshDuringMutation = true;
      return;
    }
    if (refreshRafId) cancelAnimationFrame(refreshRafId);
    refreshRafId = requestAnimationFrame(() => {
      refreshRafId = 0;
      refreshDashboard(false);
    });
  }, 40);
}

async function refreshDashboard(applyUrlParams = false) {
  try {
    const resp = await sendRpc('GET_DASHBOARD_STATE');
    uiState.vm = resp.data;
    if (applyUrlParams) {
      const params = new URLSearchParams(window.location.search);
      const urlTheme = params.get('theme');
      if (urlTheme && THEME_ORDER.includes(urlTheme) && uiState.vm?.settings) {
        uiState.vm.settings.theme = urlTheme;
      }
      const urlTab = params.get('tab');
      if (urlTab && ['review', 'cluster', 'ai', 'stash'].includes(urlTab)) {
        switchTabPane(urlTab);
      }
    }
    syncSidePanelSessionToSw();
    renderAll();
    if (applyUrlParams && uiState.activePane === 'review') {
      keepReviewPaneKeyboardFocus();
    }
  } catch (err) {
    showToast(err.message || tr('loadErrorDefault'));
  }
}

function focusQuickSearchNow() {
  switchTabPane('cluster');
  const inp = document.getElementById('inputTabSearch');
  if (inp) {
    inp.focus();
    inp.select();
  }
}

function switchTabPane(tabKey) {
  uiState.activePane = tabKey;
  document.querySelectorAll('.folder-tab').forEach((btn) => {
    const active = btn.dataset.tab === tabKey;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.id === `pane-${tabKey}`);
  });
  syncSidePanelSessionToSw();
  if (uiState.dirtyPanes.has(tabKey) && uiState.vm) {
    renderActivePaneOnly();
  }
  if (tabKey === 'review') {
    keepReviewPaneKeyboardFocus();
  }
}

/* ==================== 乐观即时更新 & 交互事件绑定 ==================== */

function applyOptimisticBatchRemovalFromReview(tabIds, nextTabId = null, addStash = false) {
  const vm = uiState.vm;
  if (!vm || !Array.isArray(vm.reviewQueue)) return;
  const rmSet = new Set(tabIds);
  const removedTabs = vm.reviewQueue.filter((t) => rmSet.has(t.id));
  vm.reviewQueue = vm.reviewQueue.filter((t) => !rmSet.has(t.id));
  if (Array.isArray(vm.reviewCategories)) {
    vm.reviewCategories = vm.reviewCategories
      .map((cat) => {
        const nextTabs = (cat.tabs || []).filter((t) => !rmSet.has(t.id));
        if (nextTabs.length === 0) return null;
        return { ...cat, tabs: nextTabs, tabIds: nextTabs.map((t) => t.id) };
      })
      .filter(Boolean);
  }
  for (const id of rmSet) uiState.selectedReviewIds.delete(id);

  const effectiveAfter = getEffectiveReviewQueue(vm);
  if (typeof nextTabId === 'number' && !rmSet.has(nextTabId)) {
    vm.activeReviewTabId = nextTabId;
  } else {
    vm.activeReviewTabId = effectiveAfter[uiState.focusIndex]?.id ?? effectiveAfter[0]?.id ?? null;
  }

  if (addStash && removedTabs.length > 0) {
    const optimisticStashes = removedTabs.map((target, i) => ({
      id: `optimistic_${Date.now()}_${i}`,
      title: target.title,
      url: target.url,
      favIconUrl: target.favIconUrl,
      domain: target.host,
      tags: [target.host.split(':')[0]],
      savedAt: Date.now()
    }));
    vm.stashItems = [...optimisticStashes, ...(vm.stashItems || [])];
  }
  if (vm.stats) {
    vm.stats.staleReviewCount = vm.reviewQueue.length;
  }
  renderAll();
  keepReviewPaneKeyboardFocus();
}

function applyOptimisticRemovalFromReview(tabId, nextTabId, addStash = false) {
  applyOptimisticBatchRemovalFromReview([tabId], nextTabId, addStash);
}

async function runMutatingRpc(rpcType, payload, toastMsg = '') {
  const seq = ++latestMutationSeq;
  uiState.inflightMutations += 1;
  try {
    const resp = await sendRpc(rpcType, payload);
    // 严格由最新一条请求更新视图，且不附加 inflightMutations<=1 条件，彻底根除并发乱序返回时的死锁卡死！
    if (seq === latestMutationSeq && resp?.data) {
      uiState.vm = resp.data;
      renderAll();
    } else if (resp?.data) {
      missedRefreshDuringMutation = true;
    }
    if (toastMsg) showToast(toastMsg);
    return resp;
  } finally {
    uiState.inflightMutations = Math.max(0, uiState.inflightMutations - 1);
    if (uiState.inflightMutations === 0 && missedRefreshDuringMutation) {
      missedRefreshDuringMutation = false;
      scheduleCoalescedRefresh('reconcile_after_mutation');
    }
    if (uiState.activePane === 'review') {
      keepReviewPaneKeyboardFocus();
    }
  }
}

async function executeFocusReviewDecision(actionKey) {
  const now = Date.now();
  if (now - lastSidepanelDecisionTs < 140) return;
  lastSidepanelDecisionTs = now;

  const queue = getEffectiveReviewQueue(uiState.vm);
  const focusTab = getCurrentFocusTab(queue);
  if (!focusTab) return;

  const nextCandidate = queue[uiState.focusIndex + 1] || queue[0] || null;
  const nextTabId = nextCandidate && nextCandidate.id !== focusTab.id ? nextCandidate.id : null;

  applyOptimisticRemovalFromReview(focusTab.id, nextTabId, actionKey === 'stash');
  if (actionKey === 'close') showToast(tr('toastClosedReview'));
  if (actionKey === 'stash') showToast(tr('toastStashedReview'));
  if (actionKey === 'keep') showToast(tr('toastKeptReview'));

  const actionMap = {
    close: 'close_next',
    stash: 'stash_next',
    keep: 'keep_next'
  };
  await runMutatingRpc('REVIEW_ACTION', {
    action: actionMap[actionKey],
    tabId: focusTab.id,
    nextTabId,
    activateNextInBrowser: true
  });
}

function syncAiTextareaHeight() {
  const textarea = document.getElementById('txtAiCommand');
  if (!textarea) return;
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(108, Math.max(24, textarea.scrollHeight))}px`;
}

async function triggerAiCommandSubmit() {
  if (uiState.aiCmdLoading) return;
  const textarea = document.getElementById('txtAiCommand');
  const prompt = textarea.value.trim();
  if (!prompt) {
    showToast(tr('toastEnterPrompt'));
    textarea.focus();
    return;
  }

  // 动态校验并按需申请用户自定义 AI 接口域名访问权限（适配 Chrome Web Store optional_host_permissions）
  const baseUrl = uiState.vm?.settings?.aiConfig?.baseUrl;
  if (baseUrl) {
    const perm = await ensureOriginPermissionForUrl(baseUrl);
    if (!perm.granted) {
      showToast(tr('toastAllowPerm'));
      return;
    }
  }

  uiState.aiSubView = 'chat';
  uiState.showAiPromptsOverride = false;
  uiState.activeAiSessionTurn = { prompt, replyMarkdown: '', readTrace: [] };
  uiState.aiCmdLoading = true;
  uiState.aiElapsedSec = 0;
  renderAiPane();

  const secTimer = setInterval(() => {
    uiState.aiElapsedSec += 1;
    const btn = document.getElementById('btnSendAiCommand');
    if (btn && uiState.aiCmdLoading) {
      btn.textContent = `⏳ ${uiState.aiElapsedSec}s`;
    }
    const streamCard = document.querySelector('#aiActiveStreamContainer .ai-latest-reply-card div');
    if (streamCard && uiState.aiCmdLoading) {
      streamCard.textContent = tr('aiThinkingStream', { sec: uiState.aiElapsedSec });
    }
  }, 1000);

  try {
    const resp = await runMutatingRpc('RUN_AI_COMMAND', { prompt });
    textarea.value = '';
    syncAiTextareaHeight();
    if (resp.planResult?.status === 'needs_clarification') {
      showToast(tr('toastAiNeedClarify'));
    } else if (resp.planResult?.status === 'needs_approval') {
      showToast(tr('toastAiPlanReady'));
    } else {
      uiState.activeAiSessionTurn = {
        prompt,
        replyMarkdown: resp.planResult?.summaryText || tr('aiCheckDoneFallback'),
        readTrace: resp.planResult?.readTrace || []
      };
      showToast(tr('toastAiReplied'));
    }
  } catch (err) {
    showToast(err.message || tr('toastAiFailed'));
  } finally {
    clearInterval(secTimer);
    uiState.aiCmdLoading = false;
    renderAll();
  }
}

async function submitPlanRevision(planId) {
  const draft = (uiState.planRevisionDrafts.get(planId) || '').trim();
  if (!draft) {
    showToast(tr('toastEnterRevision'));
    const inp = document.querySelector(`[data-revise-input-plan="${planId}"]`);
    inp?.focus();
    return;
  }
  uiState.revisingPlanId = planId;
  renderAiPane();
  try {
    const resp = await runMutatingRpc('REVISE_AI_PLAN', {
      planId,
      revisionPrompt: draft
    });
    uiState.planRevisionDrafts.delete(planId);
    uiState.approvalChecksByPlan.delete(planId);
    if (resp.planResult?.status === 'needs_clarification') {
      showToast(tr('toastAiNeedClarify'));
    } else {
      showToast(tr('toastPlanRevised'));
    }
  } catch (err) {
    showToast(err.message || tr('toastAiFailed'));
  } finally {
    uiState.revisingPlanId = null;
    renderAll();
  }
}

async function submitQuestionAnswers(questionCardId) {
  const qCard = (uiState.vm?.pendingQuestions || []).find((q) => q.questionId === questionCardId);
  if (!qCard) return;
  const draft = getOrCreateQuestionDraft(qCard);

  const answers = (qCard.questions || []).map((q) => ({
    question: q.question,
    selectedOptions: [...(draft.selectedByQ.get(q.id) || [])],
    customText: (draft.customByQ.get(q.id) || '').trim()
  }));

  uiState.answeringQuestionId = questionCardId;
  renderAiPane();
  try {
    const resp = await runMutatingRpc('ANSWER_AI_QUESTION', {
      questionId: questionCardId,
      answersPayload: { answers }
    });
    uiState.questionDrafts.delete(questionCardId);
    if (resp.planResult?.status === 'needs_approval') {
      showToast(tr('toastQuestionPlanReady'));
    }
  } catch (err) {
    showToast(err.message || tr('toastAiFailed'));
  } finally {
    uiState.answeringQuestionId = null;
    renderAll();
  }
}

function openOptionsPageHelper() {
  if (isExtensionEnv && chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    window.open('../options/options.html', '_blank');
  }
}

function bindEvents() {
  document.querySelectorAll('.folder-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTabPane(btn.dataset.tab));
  });

  document.getElementById('btnSweepNow').addEventListener('click', async () => {
    await runMutatingRpc('MANUAL_SWEEP_NOW', {}, tr('toastSwept'));
  });

  document.getElementById('btnToggleMemoryMode').addEventListener('click', async () => {
    const current = uiState.vm?.settings?.quarantineMemoryMode || 'keep-in-memory';
    const next = current === 'keep-in-memory' ? 'discard-to-disk' : 'keep-in-memory';
    const label = next === 'keep-in-memory' ? tr('toastMemKeep') : tr('toastMemDisk');
    await runMutatingRpc('SET_QUARANTINE_MEMORY_MODE', { mode: next, applyNow: true }, label);
  });

  document.getElementById('btnFlushDiskNow').addEventListener('click', async () => {
    const resp = await runMutatingRpc('FLUSH_QUARANTINE_TO_DISK_NOW', {});
    showToast(tr('toastFlushed', { count: resp.flushedCount || 0 }));
  });

  document.getElementById('btnCycleTheme').addEventListener('click', async () => {
    const current = uiState.vm?.settings?.theme || 'warm-paper';
    const next = THEME_ORDER[(THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length];
    if (uiState.vm?.settings) uiState.vm.settings.theme = next;
    applyThemeToDom(next);
    await sendRpc('UPDATE_SETTINGS', { settingsPatch: { theme: next } });
    showToast(`${tr(THEME_I18N_KEYS[next])}`);
  });

  document.getElementById('btnToggleLang')?.addEventListener('click', async () => {
    const nextLang = curLang() === 'zh-CN' ? 'en' : 'zh-CN';
    if (uiState.vm?.settings) uiState.vm.settings.uiLanguage = nextLang;
    renderAll();
    await sendRpc('UPDATE_SETTINGS', { settingsPatch: { uiLanguage: nextLang } });
    await refreshDashboard(false);
  });

  document.getElementById('btnCopyStashMd')?.addEventListener('click', async () => {
    const q = uiState.stashSearchQuery.trim().toLowerCase();
    const list = (uiState.vm?.stashItems || []).filter(
      (s) =>
        !q ||
        String(s.title || '').toLowerCase().includes(q) ||
        String(s.domain || '').toLowerCase().includes(q) ||
        (s.tags || []).some((tg) => tg.toLowerCase().includes(q))
    );
    await copyMarkdownToClipboard(formatStashToMarkdown(list, { lang: curLang() }));
  });

  document.getElementById('btnCreateWindowSnapshot')?.addEventListener('click', async () => {
    const inp = document.getElementById('inputSnapshotName');
    const name = inp?.value?.trim() || '';
    await runMutatingRpc('SAVE_WINDOW_SNAPSHOT', { name }, tr('toastSnapshotSaved'));
    if (inp) inp.value = '';
  });

  document.getElementById('btnOpenSettings').addEventListener('click', openOptionsPageHelper);
  document.getElementById('aiModelStatusText').addEventListener('click', openOptionsPageHelper);

  document.getElementById('mcpStatusBadge').addEventListener('click', async () => {
    const currentlyConnected = Boolean(uiState.vm?.mcpConnected);
    const resp = await runMutatingRpc('TOGGLE_MCP_BRIDGE_NOW', { enable: !currentlyConnected });
    if (!currentlyConnected) {
      if (resp.connRes?.connected) {
        showToast(tr('toastMcpOn'));
      } else {
        showToast(tr('toastMcpOffline'));
      }
    } else {
      showToast(tr('toastMcpOff'));
    }
  });

  document.getElementById('btnOpenUndoView')?.addEventListener('click', () => {
    uiState.aiSubView = 'undo';
    renderAiPane();
  });

  document.getElementById('btnOpenHistoryView')?.addEventListener('click', () => {
    uiState.aiSubView = 'history';
    renderAiPane();
  });

  document.getElementById('btnToggleAiPrompts')?.addEventListener('click', () => {
    if (uiState.activeAiSessionTurn && !(uiState.vm?.pendingApprovals?.length || uiState.vm?.pendingQuestions?.length)) {
      uiState.activeAiSessionTurn = null;
      uiState.showAiPromptsOverride = false;
    } else {
      uiState.showAiPromptsOverride = !uiState.showAiPromptsOverride;
    }
    renderAiPane();
  });

  document.getElementById('btnSendAiCommand').addEventListener('click', triggerAiCommandSubmit);
  document.getElementById('txtAiCommand').addEventListener('input', syncAiTextareaHeight);
  document.getElementById('txtAiCommand').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      triggerAiCommandSubmit();
    }
  });
  document.querySelectorAll('[data-quick-prompt]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const box = document.getElementById('txtAiCommand');
      box.value = chip.dataset.quickPrompt;
      uiState.showAiPromptsOverride = false;
      syncAiTextareaHeight();
      box.focus();
    });
  });

  // 实时保存提问卡手动输入与方案原地修改框草稿，并支持回车提交修改
  document.body.addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset?.reviseInputPlan) {
      uiState.planRevisionDrafts.set(t.dataset.reviseInputPlan, t.value);
    } else if (t.dataset?.qCustomCard && t.dataset?.qCustomId) {
      const qCard = (uiState.vm?.pendingQuestions || []).find((q) => q.questionId === t.dataset.qCustomCard);
      if (qCard) {
        const draft = getOrCreateQuestionDraft(qCard);
        draft.customByQ.set(t.dataset.qCustomId, t.value);
      }
    } else if (t.dataset?.qcatTitleId) {
      uiState.qCatTitleDrafts.set(t.dataset.qcatTitleId, t.value);
    }
  });

  document.body.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t.dataset?.reviseInputPlan && e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      submitPlanRevision(t.dataset.reviseInputPlan);
    }
  });

  document.getElementById('btnBatchKeepSelected')?.addEventListener('click', async () => {
    const queue = getEffectiveReviewQueue(uiState.vm);
    const targetIds =
      uiState.selectedReviewIds.size > 0
        ? [...uiState.selectedReviewIds]
        : queue.map((t) => t.id);
    if (targetIds.length === 0) return;

    applyOptimisticBatchRemovalFromReview(targetIds, null, false);
    await runMutatingRpc(
      'BATCH_KEEP_TABS',
      { tabIds: targetIds },
      tr('toastKeptCount', { count: targetIds.length })
    );
  });

  document.getElementById('btnBatchCloseSelected').addEventListener('click', async () => {
    const queue = getEffectiveReviewQueue(uiState.vm);
    const targetIds =
      uiState.selectedReviewIds.size > 0
        ? [...uiState.selectedReviewIds]
        : queue.map((t) => t.id);
    if (targetIds.length === 0) return;

    applyOptimisticBatchRemovalFromReview(targetIds, null, false);
    await runMutatingRpc('BATCH_CLOSE_TABS', { tabIds: targetIds }, tr('toastCleanedCount', { count: targetIds.length }));
  });

  document.getElementById('btnBatchStashSelected').addEventListener('click', async () => {
    const queue = getEffectiveReviewQueue(uiState.vm);
    const targetIds =
      uiState.selectedReviewIds.size > 0
        ? [...uiState.selectedReviewIds]
        : queue.map((t) => t.id);
    if (targetIds.length === 0) return;

    applyOptimisticBatchRemovalFromReview(targetIds, null, true);
    await runMutatingRpc('BATCH_STASH_TABS', { tabIds: targetIds, closeAfter: true }, tr('toastStashedCount', { count: targetIds.length }));
  });

  document.getElementById('inputTabSearch').addEventListener('input', (e) => {
    uiState.tabSearchQuery = e.target.value;
    renderClusterPane();
  });

  // 跨窗口秒搜框按 Enter 直跳第一个匹配网页（无论在当前窗口还是其他窗口）
  document.getElementById('inputTabSearch').addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const q = uiState.tabSearchQuery.trim().toLowerCase();
    if (!q || !uiState.vm) return;
    e.preventDefault();

    const vm = uiState.vm;
    const localHit =
      (vm.ungroupedTabs || []).find((t) => t.title.toLowerCase().includes(q) || t.host.toLowerCase().includes(q)) ||
      (vm.protectedGroups || [])
        .flatMap((g) => g.tabs || [])
        .find((t) => t.title.toLowerCase().includes(q) || t.host.toLowerCase().includes(q));

    if (localHit) {
      await runMutatingRpc('INSPECT_REVIEW_TAB', { tabId: localHit.id, lockTime: false });
      return;
    }

    const extHit = (vm.otherWindowTabs || []).find(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.host.toLowerCase().includes(q) ||
        (t.groupTitle && t.groupTitle.toLowerCase().includes(q))
    );
    if (extHit) {
      await runMutatingRpc('SWITCH_TO_EXTERNAL_TAB', {
        tabId: extHit.id,
        targetWindowId: extHit.windowId
      });
    }
  });

  document.getElementById('inputStashSearch').addEventListener('input', (e) => {
    uiState.stashSearchQuery = e.target.value;
    renderStashPane();
  });

  document.getElementById('btnLocalRefresh').addEventListener('click', async () => {
    await refreshDashboard(false);
    showToast(tr('toastLocalRefreshed'));
  });

  document.getElementById('btnAiCluster').addEventListener('click', async () => {
    if (uiState.aiLoading) return;
    uiState.aiLoading = true;
    renderClusterPane();
    try {
      const resp = await runMutatingRpc('RUN_AI_CLUSTER');
      showToast(resp.count > 0 ? tr('toastAiClusterFound', { count: resp.count }) : tr('toastAiClusterNone'));
    } catch (err) {
      showToast(err.message || tr('toastConfigAiFirst'));
    } finally {
      uiState.aiLoading = false;
      renderActivePaneOnly();
    }
  });

  document.body.addEventListener('click', async (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;

    try {
      if (action === 'open-ext-file-access') {
        await sendRpc('OPEN_EXTENSION_DETAILS', {});
      } else if (action === 'switch-to-cluster') {
        switchTabPane('cluster');
      } else if (action === 'switch-to-ai') {
        switchTabPane('ai');
      } else if (action === 'set-review-view-mode') {
        const nextMode = target.dataset.mode === 'time' ? 'time' : 'category';
        if (uiState.reviewViewMode !== nextMode) {
          uiState.reviewViewMode = nextMode;
          syncSidePanelSessionToSw();
          renderReviewPane();
          keepReviewPaneKeyboardFocus();
        }
      } else if (action === 'run-quarantine-ai-cluster') {
        if (uiState.quarantineAiLoading) return;
        uiState.quarantineAiLoading = true;
        uiState.reviewViewMode = 'category';
        renderReviewPane();
        try {
          const resp = await runMutatingRpc('RUN_QUARANTINE_AI_CLUSTER', {});
          showToast(
            resp.count > 0
              ? tr('toastQAiFound', { count: resp.count })
              : tr('toastQAiNone')
          );
        } catch (err) {
          showToast(err.message || tr('toastConfigAiFirst'));
        } finally {
          uiState.quarantineAiLoading = false;
          renderActivePaneOnly();
        }
      } else if (action === 'reorder-quarantine-bar') {
        const resp = await runMutatingRpc('REORDER_QUARANTINE_TABS', {});
        const moved = resp.reorderRes?.movedCount || 0;
        showToast(
          moved > 0
            ? tr('toastReorderedBar', { count: moved })
            : tr('toastAlreadyOrderedBar')
        );
      } else if (action === 'toggle-qcat-collapse') {
        const cid = target.dataset.catId;
        if (uiState.collapsedQCatIds.has(cid)) uiState.collapsedQCatIds.delete(cid);
        else uiState.collapsedQCatIds.add(cid);
        renderReviewPane();
        keepReviewPaneKeyboardFocus();
      } else if (action === 'toggle-qcat-select') {
        const ids = (target.dataset.tabIds || '').split(',').map(Number).filter(Boolean);
        if (target.checked) {
          for (const id of ids) uiState.selectedReviewIds.add(id);
        } else {
          for (const id of ids) uiState.selectedReviewIds.delete(id);
        }
        renderReviewPane();
        keepReviewPaneKeyboardFocus();
      } else if (action === 'qcat-pack-group') {
        const cid = target.dataset.catId;
        const tabIds = (target.dataset.tabIds || '').split(',').map(Number).filter(Boolean);
        if (tabIds.length === 0) return;
        const existingGroupId = target.dataset.existingGroupId ? Number(target.dataset.existingGroupId) : null;
        const card = target.closest('.q-cat-card');
        const inp = card?.querySelector('.q-cat-title-input');
        const title = inp?.value?.trim() || uiState.qCatTitleDrafts.get(cid) || target.dataset.defaultTitle || tr('defaultGroupTitle');
        const color = target.dataset.color || 'orange';
        applyOptimisticBatchRemovalFromReview(tabIds, null, false);
        uiState.qCatTitleDrafts.delete(cid);
        await runMutatingRpc(
          'APPLY_CLUSTER_GROUP',
          { tabIds, title, color, existingGroupId },
          existingGroupId
            ? tr('toastJoinedGroup', { count: tabIds.length, title })
            : tr('toastPackedGroup', { count: tabIds.length, title })
        );
      } else if (action === 'qcat-keep-all') {
        const tabIds = (target.dataset.tabIds || '').split(',').map(Number).filter(Boolean);
        if (tabIds.length === 0) return;
        const catTitle = target.dataset.catTitle || '';
        applyOptimisticBatchRemovalFromReview(tabIds, null, false);
        await runMutatingRpc(
          'BATCH_KEEP_TABS',
          { tabIds, categoryTitle: catTitle },
          tr('toastKeptCount', { count: tabIds.length })
        );
      } else if (action === 'qcat-stash-all') {
        const tabIds = (target.dataset.tabIds || '').split(',').map(Number).filter(Boolean);
        if (tabIds.length === 0) return;
        const catTitle = target.dataset.catTitle || '';
        applyOptimisticBatchRemovalFromReview(tabIds, null, true);
        await runMutatingRpc(
          'BATCH_STASH_TABS',
          { tabIds, closeAfter: true, customTag: catTitle },
          tr('toastStashedCount', { count: tabIds.length })
        );
      } else if (action === 'qcat-close-all') {
        const tabIds = (target.dataset.tabIds || '').split(',').map(Number).filter(Boolean);
        if (tabIds.length === 0) return;
        applyOptimisticBatchRemovalFromReview(tabIds, null, false);
        await runMutatingRpc(
          'BATCH_CLOSE_TABS',
          { tabIds },
          tr('toastCleanedCount', { count: tabIds.length })
        );
      } else if (action === 'single-keep') {
        const tabId = Number(target.dataset.tabId);
        const curFocus = getCurrentFocusTab(getEffectiveReviewQueue(uiState.vm));
        if (uiState.activePane === 'review' && curFocus && curFocus.id === tabId) {
          await executeFocusReviewDecision('keep');
        } else {
          applyOptimisticRemovalFromReview(tabId, null, false);
          await runMutatingRpc('BATCH_KEEP_TABS', { tabIds: [tabId] }, tr('toastKeptReview'));
        }
      } else if (action === 'start-focus-review') {
        uiState.focusIndex = 0;
        await runMutatingRpc('START_FOCUS_REVIEW', {}, tr('lockPeekHint'));
      } else if (action === 'focus-browser-tab') {
        const tabId = Number(target.dataset.tabId);
        await runMutatingRpc('INSPECT_REVIEW_TAB', { tabId, lockTime: true, activateBrowserTab: true });
        keepReviewPaneKeyboardFocus();
      } else if (action === 'jump-review-index') {
        uiState.focusIndex = Number(target.dataset.index) || 0;
        const tabId = Number(target.dataset.tabId);
        if (uiState.vm) {
          uiState.vm.activeReviewTabId = tabId;
          renderReviewPane();
        }
        keepReviewPaneKeyboardFocus();
        await runMutatingRpc('INSPECT_REVIEW_TAB', { tabId, lockTime: true, activateBrowserTab: true });
      } else if (action === 'prev-focus' || action === 'next-focus') {
        const queue = getEffectiveReviewQueue(uiState.vm);
        if (queue.length === 0) return;
        uiState.focusIndex =
          action === 'next-focus'
            ? (uiState.focusIndex + 1) % queue.length
            : (uiState.focusIndex - 1 + queue.length) % queue.length;
        const nextTab = queue[uiState.focusIndex];
        if (uiState.vm) {
          uiState.vm.activeReviewTabId = nextTab.id;
          renderReviewPane();
        }
        keepReviewPaneKeyboardFocus();
        await runMutatingRpc('INSPECT_REVIEW_TAB', { tabId: nextTab.id, lockTime: true, activateBrowserTab: true });
      } else if (action === 'review-close') {
        await executeFocusReviewDecision('close');
      } else if (action === 'review-stash') {
        await executeFocusReviewDecision('stash');
      } else if (action === 'review-keep') {
        await executeFocusReviewDecision('keep');
      } else if (action === 'toggle-protect-tab') {
        const tabId = Number(target.dataset.tabId);
        const queue = getEffectiveReviewQueue(uiState.vm);
        const curFocus = getCurrentFocusTab(queue);
        let nextTabId = null;
        if (uiState.activePane === 'review' && curFocus && curFocus.id === tabId) {
          const nextCand = queue[uiState.focusIndex + 1] || queue[0] || null;
          nextTabId = nextCand && nextCand.id !== tabId ? nextCand.id : null;
        }
        const resp = await runMutatingRpc('TOGGLE_TAB_PROTECTION', {
          tabId,
          advanceReview: uiState.activePane === 'review',
          nextTabId
        });
        showToast(resp.nowProtected ? tr('toastProtectedOn') : tr('toastProtectedOff'));
      } else if (action === 'toggle-select') {
        const tabId = Number(target.dataset.tabId);
        if (target.checked) uiState.selectedReviewIds.add(tabId);
        else uiState.selectedReviewIds.delete(tabId);
        renderReviewPane();
        keepReviewPaneKeyboardFocus();
      } else if (action === 'toggle-select-all') {
        const queue = getEffectiveReviewQueue(uiState.vm);
        if (uiState.selectedReviewIds.size === queue.length) {
          uiState.selectedReviewIds.clear();
        } else {
          for (const t of queue) uiState.selectedReviewIds.add(t.id);
        }
        renderReviewPane();
        keepReviewPaneKeyboardFocus();
      } else if (action === 'single-close') {
        const tabId = Number(target.dataset.tabId);
        const curFocus = getCurrentFocusTab(getEffectiveReviewQueue(uiState.vm));
        if (uiState.activePane === 'review' && curFocus && curFocus.id === tabId) {
          await executeFocusReviewDecision('close');
        } else {
          applyOptimisticRemovalFromReview(tabId, null, false);
          await runMutatingRpc('BATCH_CLOSE_TABS', { tabIds: [tabId] }, tr('toastClosedReview'));
        }
      } else if (action === 'single-stash') {
        const tabId = Number(target.dataset.tabId);
        const curFocus = getCurrentFocusTab(getEffectiveReviewQueue(uiState.vm));
        if (uiState.activePane === 'review' && curFocus && curFocus.id === tabId) {
          await executeFocusReviewDecision('stash');
        } else {
          applyOptimisticRemovalFromReview(tabId, null, true);
          showToast(tr('toastStashedCount', { count: 1 }));
          await runMutatingRpc('BATCH_STASH_TABS', { tabIds: [tabId], closeAfter: true });
        }
      } else if (action === 'activate-normal-tab') {
        const tabId = Number(target.dataset.tabId);
        await runMutatingRpc('INSPECT_REVIEW_TAB', { tabId, lockTime: false, activateBrowserTab: true });
      } else if (action === 'toggle-protected-group') {
        const gid = Number(target.dataset.groupId);
        uiState.expandedProtectedGroupId = uiState.expandedProtectedGroupId === gid ? null : gid;
        renderClusterPane();
      } else if (action === 'join-existing-group') {
        const groupId = Number(target.dataset.groupId);
        const tabIds = target.dataset.tabIds.split(',').map(Number).filter(Boolean);
        await runMutatingRpc('APPLY_CLUSTER_GROUP', { tabIds, existingGroupId: groupId }, tr('toastGroupedTo', { title: '' }));
      } else if (action === 'apply-cluster-group') {
        const card = target.closest('.cluster-card');
        const input = card?.querySelector('.cluster-title-input');
        const title = input?.value?.trim() || tr('defaultGroupTitle');
        const tabIds = target.dataset.tabIds.split(',').map(Number).filter(Boolean);
        const existingGroupId = target.dataset.existingGroupId ? Number(target.dataset.existingGroupId) : null;
        const color = target.dataset.color || 'blue';
        await runMutatingRpc(
          'APPLY_CLUSTER_GROUP',
          { tabIds, title, color, existingGroupId },
          tr('toastGroupedTo', { title })
        );
      } else if (action === 'cluster-stash') {
        const card = target.closest('.cluster-card');
        const customTag = card?.querySelector('.cluster-title-input')?.value?.trim() || '';
        const tabIds = target.dataset.tabIds.split(',').map(Number).filter(Boolean);
        await runMutatingRpc('BATCH_STASH_TABS', { tabIds, closeAfter: true, customTag }, tr('toastStashedCount', { count: tabIds.length }));
      } else if (action === 'cluster-close') {
        const tabIds = target.dataset.tabIds.split(',').map(Number).filter(Boolean);
        await runMutatingRpc('BATCH_CLOSE_TABS', { tabIds }, tr('toastCleanedCount', { count: tabIds.length }));
      } else if (action === 'undo-auto-join') {
        await runMutatingRpc('UNDO_AUTO_JOIN', { logId: target.dataset.logId }, tr('toastUndidAutoJoin'));
      } else if (action === 'dismiss-auto-join') {
        await runMutatingRpc('DISMISS_AUTO_JOIN_LOGS');
      } else if (action === 'select-q-option') {
        const cardId = target.dataset.questionCardId;
        const qid = target.dataset.qid;
        const isMulti = target.dataset.multi === '1';
        const optIdx = Number(target.dataset.optIdx);
        const qCard = (uiState.vm?.pendingQuestions || []).find((q) => q.questionId === cardId);
        const qObj = qCard?.questions?.find((x) => x.id === qid);
        if (qCard && qObj) {
          const optVal = qObj.options[optIdx];
          const draft = getOrCreateQuestionDraft(qCard);
          const set = draft.selectedByQ.get(qid) || new Set();
          if (isMulti) {
            if (target.checked) set.add(optVal);
            else set.delete(optVal);
          } else {
            set.clear();
            set.add(optVal);
          }
          draft.selectedByQ.set(qid, set);
          renderAiPane();
        }
      } else if (action === 'submit-ai-question') {
        await submitQuestionAnswers(target.dataset.questionCardId);
      } else if (action === 'dismiss-ai-question') {
        const cid = target.dataset.questionCardId;
        uiState.questionDrafts.delete(cid);
        await runMutatingRpc('DISMISS_AI_QUESTION', { questionId: cid }, tr('toastDismissedQuestion'));
      } else if (action === 'revise-ai-plan') {
        await submitPlanRevision(target.dataset.planId);
      } else if (action === 'toggle-approval-item') {
        const planId = target.dataset.planId;
        const itemId = target.dataset.itemId;
        const plan = (uiState.vm?.pendingApprovals || []).find((p) => p.planId === planId);
        if (plan) {
          const set = getCheckedSetForPlan(plan);
          if (target.checked) set.add(itemId);
          else set.delete(itemId);
          renderAiPane();
        }
      } else if (action === 'toggle-approval-all') {
        const planId = target.dataset.planId;
        const plan = (uiState.vm?.pendingApprovals || []).find((p) => p.planId === planId);
        if (plan) {
          const set = getCheckedSetForPlan(plan);
          if (set.size === plan.items.length) set.clear();
          else plan.items.forEach((i) => set.add(i.itemId));
          renderAiPane();
        }
      } else if (action === 'back-to-ai-chat') {
        uiState.aiSubView = 'chat';
        renderAiPane();
      } else if (action === 'reset-ai-stage') {
        uiState.activeAiSessionTurn = null;
        uiState.showAiPromptsOverride = false;
        renderAiPane();
      } else if (action === 'approve-ai-plan') {
        const planId = target.dataset.planId;
        const plan = (uiState.vm?.pendingApprovals || []).find((p) => p.planId === planId);
        if (!plan) return;
        const approvedItemIds = [...getCheckedSetForPlan(plan)];
        if (approvedItemIds.length === 0) return;
        const resp = await runMutatingRpc('APPROVE_AI_PLAN', { planId, approvedItemIds });
        const execCount = resp.outcome?.executedCount || approvedItemIds.length;
        uiState.approvalChecksByPlan.delete(planId);
        uiState.planRevisionDrafts.delete(planId);
        uiState.activeAiSessionTurn = {
          prompt: plan.userPrompt || '',
          replyMarkdown: tr('aiExecutedSummaryMd', { count: execCount }),
          readTrace: []
        };
        renderAiPane();
        showToast(tr('toastExecutedPlan', { count: execCount }));
      } else if (action === 'reject-ai-plan') {
        const planId = target.dataset.planId;
        uiState.approvalChecksByPlan.delete(planId);
        uiState.planRevisionDrafts.delete(planId);
        uiState.activeAiSessionTurn = null;
        await runMutatingRpc('REJECT_AI_PLAN', { planId }, tr('toastRejectedPlan'));
      } else if (action === 'set-ledger-filter') {
        uiState.ledgerFilter = target.dataset.filter || 'all';
        renderAiPane();
      } else if (action === 'undo-op-entry') {
        const opId = target.dataset.opId;
        await runMutatingRpc('UNDO_OPERATION_BY_ID', { opId }, tr('toastUndone'));
      } else if (action === 'clear-ai-history') {
        await runMutatingRpc('CLEAR_AI_HISTORY', {});
      } else if (action === 'toggle-noise-details') {
        uiState.showNoiseDetails = !uiState.showNoiseDetails;
        renderStashPane();
      } else if (action === 'quick-clean-all') {
        const resp = await runMutatingRpc('RUN_QUICK_NOISE_CLEAN', { mode: 'all' });
        showToast(tr('toastNoiseCleanedAll', { count: resp.closedCount }));
      } else if (action === 'quick-clean-dup') {
        const resp = await runMutatingRpc('RUN_QUICK_NOISE_CLEAN', { mode: 'duplicates' });
        showToast(tr('toastNoiseCleanedDup', { count: resp.closedCount }));
      } else if (action === 'restore-stash') {
        const keep = target.dataset.keep === 'true';
        await runMutatingRpc('RESTORE_STASH_ITEM', {
          stashId: target.dataset.stashId,
          removeAfterRestore: !keep
        });
      } else if (action === 'qcat-copy-md') {
        const cid = target.dataset.catId;
        const cat = (uiState.vm?.reviewCategories || []).find((c) => c.id === cid);
        if (cat) {
          await copyMarkdownToClipboard(formatCategoryToMarkdown(cat, { lang: curLang() }));
        }
      } else if (action === 'set-stash-submode') {
        uiState.stashSubMode = target.dataset.submode === 'snapshots' ? 'snapshots' : 'links';
        renderStashPane();
      } else if (action === 'restore-win-snapshot') {
        await runMutatingRpc(
          'RESTORE_WINDOW_SNAPSHOT',
          { snapshotId: target.dataset.snapshotId },
          tr('toastSnapshotRestored')
        );
      } else if (action === 'copy-win-snapshot-md') {
        const snap = (uiState.vm?.windowSnapshots || []).find((s) => s.id === target.dataset.snapshotId);
        if (snap) {
          await copyMarkdownToClipboard(formatWindowSnapshotToMarkdown(snap, { lang: curLang() }));
        }
      } else if (action === 'toggle-win-snapshot-detail') {
        const sid = target.dataset.snapshotId;
        if (uiState.expandedSnapshotIds.has(sid)) uiState.expandedSnapshotIds.delete(sid);
        else uiState.expandedSnapshotIds.add(sid);
        renderStashPane();
      } else if (action === 'delete-win-snapshot') {
        const sid = target.dataset.snapshotId;
        uiState.expandedSnapshotIds.delete(sid);
        await runMutatingRpc('DELETE_WINDOW_SNAPSHOT', { snapshotId: sid });
      } else if (action === 'switch-ext-tab') {
        await runMutatingRpc('SWITCH_TO_EXTERNAL_TAB', {
          tabId: Number(target.dataset.tabId),
          targetWindowId: Number(target.dataset.targetWinId)
        });
      } else if (action === 'pull-ext-tab') {
        await runMutatingRpc(
          'PULL_EXTERNAL_TAB_HERE',
          { tabId: Number(target.dataset.tabId) },
          tr('toastPulledTab')
        );
      } else if (action === 'delete-stash') {
        await runMutatingRpc('DELETE_STASH_ITEM', { stashId: target.dataset.stashId });
      }
    } catch (err) {
      showToast(err.message || tr('rpcErrorDefault'));
    }
  });

  document.addEventListener('keydown', async (e) => {
    if (isEditableInputFocused(document.activeElement)) return;
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (uiState.activePane !== 'review') return;

    const key = String(e.key || '').toLowerCase();
    const code = String(e.code || '');
    const isX = key === 'x' || code === 'KeyX';
    const isS = key === 's' || code === 'KeyS';
    const isKeep = key === 'd' || code === 'KeyD' || key === 'k' || code === 'KeyK';
    const isPrev = e.key === 'ArrowLeft' || key === 'q' || code === 'KeyQ';
    const isNext = e.key === 'ArrowRight' || key === 'e' || code === 'KeyE';

    if (isX || isS || isKeep) {
      e.preventDefault();
      e.stopPropagation();
      // 防止长按键盘自动重复误删整列，仅响应每次独立敲击，支持单手快速连按 X / S / D
      if (e.repeat) return;
      if (isX) await executeFocusReviewDecision('close');
      else if (isS) await executeFocusReviewDecision('stash');
      else if (isKeep) await executeFocusReviewDecision('keep');
      return;
    }

    if (isNext || isPrev) {
      const queue = getEffectiveReviewQueue(uiState.vm);
      if (queue.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      uiState.focusIndex = isNext
        ? (uiState.focusIndex + 1) % queue.length
        : (uiState.focusIndex - 1 + queue.length) % queue.length;
      const nextTab = queue[uiState.focusIndex];
      if (uiState.vm) {
        uiState.vm.activeReviewTabId = nextTab.id;
        renderReviewPane();
      }
      keepReviewPaneKeyboardFocus();
      await runMutatingRpc('INSPECT_REVIEW_TAB', {
        tabId: nextTab.id,
        lockTime: true,
        activateBrowserTab: true
      });
      return;
    }

    if ((e.key === ' ' || code === 'Space') && document.activeElement?.tagName !== 'BUTTON') {
      const queue = getEffectiveReviewQueue(uiState.vm);
      const focusTab = getCurrentFocusTab(queue);
      if (!focusTab) return;
      e.preventDefault();
      await runMutatingRpc('INSPECT_REVIEW_TAB', {
        tabId: focusTab.id,
        lockTime: true,
        activateBrowserTab: true
      });
      keepReviewPaneKeyboardFocus();
    }
  });

  if (isExtensionEnv && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'TABPULSE_REFRESH') {
        scheduleCoalescedRefresh(msg.reason);
      } else if (msg?.type === 'TABPULSE_FOCUS_SEARCH') {
        focusQuickSearchNow();
      }
    });
  }
}

bindEvents();
refreshDashboard(true);
