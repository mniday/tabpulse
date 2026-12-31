/**
 * TabPulse 标签管家 - 独立宽屏规则与 AI / MCP 设置中心控制器 (v1.2)
 * 支持：
 * 1) 待清理驻留策略切换（默认保留在内存中 keep-in-memory vs 写到磁盘缓存释放内存 discard-to-disk）
 * 2) /models 自动拉取模型列表 + 关键词过滤点选写入输入框 + 自由手动输入模型 ID
 * 3) 自定义思考强度（默认 高 high）与请求超时设置
 * 4) 本地 MCP Server 桥接开关与配置 JSON 一键复制
 */
import {
  DEFAULT_SETTINGS,
  TAB_GROUP_COLORS,
  AI_PROVIDER_PRESETS
} from '../shared/constants.js';
import {
  resolveUiLanguage,
  t,
  applyDomI18n
} from '../shared/i18n.js';
import {
  detectBrowserInfo,
  ensureOriginPermissionForUrl
} from '../shared/permissions.js';

const isExtensionEnv = typeof chrome !== 'undefined' && Boolean(chrome?.runtime?.id);

let currentSettings = structuredClone(DEFAULT_SETTINGS);
let modelFilterKeyword = '';
let lastStashCount = 0;
let lastMcpConnected = false;
let lastSnapshotCount = 0;

const COLOR_I18N_KEY_MAP = {
  grey: 'optColorGrey',
  blue: 'optColorBlue',
  red: 'optColorRed',
  yellow: 'optColorYellow',
  green: 'optColorGreen',
  pink: 'optColorPink',
  purple: 'optColorPurple',
  cyan: 'optColorCyan',
  orange: 'optColorOrange'
};

const PRESET_LABEL_I18N_MAP = {
  newapi: 'optPresetNewapi',
  volcengine: 'optPresetVolc',
  deepseek: 'optPresetDeepseek',
  ollama: 'optPresetOllama'
};

function optLang() {
  return resolveUiLanguage(currentSettings?.uiLanguage || 'auto');
}

function otr(key, vars = {}) {
  return t(key, vars, optLang());
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toastBanner');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), 2400);
}

async function sendRpc(type, payload = {}) {
  if (!isExtensionEnv) {
    if (type === 'GET_SETTINGS_STATE') {
      return {
        ok: true,
        data: {
          settings: {
            ...currentSettings,
            domainRules: [
              { id: 'r1', pattern: '*n8n*', targetGroupTitle: 'n8n', enabled: true },
              { id: 'r2', pattern: '*github.com*', targetGroupTitle: 'GitHub', enabled: true },
              { id: 'r3', pattern: '*localhost:3000*', targetGroupTitle: 'Local Dev', enabled: true }
            ],
            aiConfig: {
              ...currentSettings.aiConfig,
              fetchedModels: ['gemini-4-neon', 'gemini-4-helium', 'deepseek-reasoner', 'deepseek-chat', 'gpt-4o']
            }
          },
          stashCount: 15,
          mcpConnected: true
        }
      };
    }
    if (type === 'FETCH_AI_MODELS') {
      return {
        ok: true,
        models: ['gemini-4-neon', 'gemini-4-helium', 'deepseek-reasoner', 'deepseek-chat', 'gpt-4o']
      };
    }
    if (type === 'UPDATE_SETTINGS') {
      currentSettings = { ...currentSettings, ...(payload.settingsPatch || {}) };
      return { ok: true, settings: currentSettings };
    }
    return { ok: true, rules: [] };
  }
  const resp = await chrome.runtime.sendMessage({ type, ...payload });
  if (!resp?.ok) throw new Error(resp?.error || otr('rpcErrorDefault'));
  return resp;
}

function applyThemeUI(theme) {
  document.documentElement.setAttribute('data-theme', theme || 'warm-paper');
  document.querySelectorAll('[data-theme-pick]').forEach((btn) => {
    btn.classList.toggle('selected', btn.dataset.themePick === theme);
  });
}

function renderColorPicker(selectedColor) {
  const wrap = document.getElementById('quarantineColorPicker');
  wrap.innerHTML = Object.entries(TAB_GROUP_COLORS)
    .map(
      ([colorKey, info]) => `
      <button
        type="button"
        class="color-choice ${colorKey === selectedColor ? 'active' : ''}"
        data-color-key="${colorKey}"
        style="background:${info.hex}"
        title="${escapeHtml(otr(COLOR_I18N_KEY_MAP[colorKey] || colorKey))}"
      ></button>
    `
    )
    .join('');
}

function renderDomainRules() {
  const container = document.getElementById('domainRulesContainer');
  const rules = currentSettings.domainRules || [];
  if (rules.length === 0) {
    container.innerHTML = `
      <div style="padding:12px; border-radius:8px; border:1px dashed var(--border-subtle); color:var(--text-muted); font-size:12px; text-align:center;">
        ${escapeHtml(otr('optEmptyRules'))}
      </div>
    `;
    return;
  }

  container.innerHTML = rules
    .map(
      (r, idx) => `
      <div class="rule-item-row" data-rule-index="${idx}">
        <input
          type="text"
          class="text-input rule-pattern"
          placeholder="${escapeHtml(otr('optRulePatternPh'))}"
          value="${escapeHtml(r.pattern)}"
        />
        <span style="font-weight:700; color:var(--text-muted);">→</span>
        <input
          type="text"
          class="text-input rule-target"
          placeholder="${escapeHtml(otr('optRuleTargetPh'))}"
          value="${escapeHtml(r.targetGroupTitle)}"
        />
        <div style="display:flex; align-items:center; gap:4px;">
          <input type="checkbox" class="switch-toggle rule-enabled" title="${escapeHtml(otr('optTipEnableRule'))}" ${r.enabled !== false ? 'checked' : ''} />
          <button type="button" class="row-action-icon danger btn-del-rule" data-del-index="${idx}" title="${escapeHtml(otr('optTipDelete'))}">✕</button>
        </div>
      </div>
    `
    )
    .join('');
}

function renderExemptDomains() {
  const container = document.getElementById('exemptDomainsContainer');
  if (!container) return;
  const list = currentSettings.exemptDomainPatterns || [];
  if (list.length === 0) {
    container.innerHTML = `
      <div style="padding:11px; border-radius:8px; border:1px dashed var(--border-subtle); color:var(--text-muted); font-size:12px; text-align:center;">
        ${escapeHtml(otr('optEmptyExempt'))}
      </div>
    `;
    return;
  }

  container.innerHTML = list
    .map(
      (item, idx) => `
      <div class="rule-item-row exempt-item-row" data-exempt-index="${idx}">
        <input
          type="text"
          class="text-input exempt-pattern"
          placeholder="${escapeHtml(otr('optExemptPatternPh'))}"
          value="${escapeHtml(item.pattern)}"
        />
        <span style="font-weight:700; color:var(--text-muted);">·</span>
        <input
          type="text"
          class="text-input exempt-note"
          placeholder="${escapeHtml(otr('optExemptNotePh'))}"
          value="${escapeHtml(item.note || '')}"
        />
        <div style="display:flex; align-items:center; gap:4px;">
          <input type="checkbox" class="switch-toggle exempt-enabled" title="${escapeHtml(otr('optTipEnableExempt'))}" ${item.enabled !== false ? 'checked' : ''} />
          <button type="button" class="row-action-icon danger btn-del-exempt" data-del-exempt-index="${idx}" title="${escapeHtml(otr('optTipDelete'))}">✕</button>
        </div>
      </div>
    `
    )
    .join('');
}

function collectExemptDomainsFromDom() {
  const rows = [...document.querySelectorAll('.exempt-item-row')];
  return rows
    .map((row, idx) => ({
      id: currentSettings.exemptDomainPatterns?.[idx]?.id || `exempt_${Date.now()}_${idx}`,
      pattern: row.querySelector('.exempt-pattern')?.value?.trim() || '',
      note: row.querySelector('.exempt-note')?.value?.trim() || '',
      enabled: Boolean(row.querySelector('.exempt-enabled')?.checked)
    }))
    .filter((item) => item.pattern);
}

/**
 * 渲染自动获取到的模型列表抽屉 + 原生 <datalist> 补全
 */
function renderFetchedModelsUI() {
  const models = Array.isArray(currentSettings.aiConfig?.fetchedModels)
    ? currentSettings.aiConfig.fetchedModels
    : [];
  const datalist = document.getElementById('fetchedModelsDatalist');
  const drawer = document.getElementById('modelPickerDrawer');
  const countLabel = document.getElementById('fetchedModelsCountLabel');
  const chipsContainer = document.getElementById('modelChipsContainer');
  const currentTyped = document.getElementById('txtAiModel').value.trim();

  datalist.innerHTML = models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');

  if (models.length === 0) {
    drawer.classList.remove('open');
    return;
  }

  drawer.classList.add('open');
  const kw = modelFilterKeyword.trim().toLowerCase();
  const visibleModels = kw ? models.filter((m) => m.toLowerCase().includes(kw)) : models;

  countLabel.textContent = kw
    ? otr('optFetchedCountFilter', { vis: visibleModels.length, total: models.length })
    : otr('optFetchedCountAll', { total: models.length });

  chipsContainer.innerHTML = visibleModels
    .map(
      (m) => `
      <button
        type="button"
        class="model-id-chip ${m === currentTyped ? 'active' : ''}"
        data-pick-model="${escapeHtml(m)}"
      >
        ${escapeHtml(m)}
      </button>
    `
    )
    .join('');
}

function collectRulesFromDom() {
  const rows = [...document.querySelectorAll('#domainRulesContainer .rule-item-row')];
  return rows
    .map((row, idx) => ({
      id: currentSettings.domainRules?.[idx]?.id || `rule_${Date.now()}_${idx}`,
      pattern: row.querySelector('.rule-pattern')?.value?.trim() || '',
      targetGroupTitle: row.querySelector('.rule-target')?.value?.trim() || '',
      enabled: Boolean(row.querySelector('.rule-enabled')?.checked)
    }))
    .filter((r) => r.pattern && r.targetGroupTitle);
}

function collectFormSettings() {
  const excludeMedia = document.getElementById('chkExcludeActiveMedia').checked;
  const aiBaseUrl = document.getElementById('txtAiBaseUrl').value.trim();
  const aiModel = document.getElementById('txtAiModel').value.trim();
  const aiApiKey = document.getElementById('txtAiApiKey').value.trim();
  const memoryMode = document.getElementById('selQuarantineMemoryMode').value === 'discard-to-disk'
    ? 'discard-to-disk'
    : 'keep-in-memory';
  const reasoningEffort = document.getElementById('selReasoningEffort').value || 'high';
  const timeoutSeconds = Math.max(60, Number(document.getElementById('numAiTimeoutSec').value) || 600);
  const enableLocalMcpBridge = document.getElementById('chkEnableMcpBridge').checked;

  return {
    ...currentSettings,
    normalStaleHours: Math.max(0.25, Number(document.getElementById('numNormalHours').value) || 24),
    searchStaleHours: Math.max(0.1, Number(document.getElementById('numSearchHours').value) || 2),
    undoRetentionDays: Math.max(1, Math.min(365, Number(document.getElementById('numUndoRetentionDays').value) || 7)),
    quarantineMemoryMode: memoryMode,
    autoDiscardOnQuarantine: memoryMode === 'discard-to-disk',
    quarantineGroupTitle: document.getElementById('txtQuarantineTitle').value.trim() || '⏳ 待清理',
    autoQuarantine: document.getElementById('chkAutoQuarantine').checked,
    protectExistingGroups: document.getElementById('chkProtectGroups').checked,
    freezeQuarantineOnInspect: document.getElementById('chkFreezeReview').checked,
    excludePinned: excludeMedia,
    excludeAudible: excludeMedia,
    autoJoinExistingGroups: document.getElementById('chkAutoJoinExisting').checked,
    minClusterSize: Math.max(2, Number(document.getElementById('numMinClusterSize').value) || 3),
    autoCreateNewClusterGroups: document.getElementById('chkAutoCreateClusters').checked,
    uiLanguage: document.getElementById('selUiLanguage')?.value || 'auto',
    domainRules: collectRulesFromDom(),
    exemptDomainPatterns: collectExemptDomainsFromDom(),
    aiConfig: {
      ...currentSettings.aiConfig,
      enabled: Boolean(aiBaseUrl && aiModel),
      baseUrl: aiBaseUrl,
      model: aiModel,
      apiKey: aiApiKey,
      reasoningEffort,
      timeoutSeconds,
      mcpBridgeUserOptIn: enableLocalMcpBridge,
      enableLocalMcpBridge
    }
  };
}

function applyOptionsLanguageUI() {
  const lang = optLang();
  applyDomI18n(document, lang);

  // 若原生待清理标签组名仍处于默认名称，随中英文切换自动同步输入框展示
  const qTitleInput = document.getElementById('txtQuarantineTitle');
  if (qTitleInput) {
    const curVal = qTitleInput.value.trim();
    if (!curVal || curVal === '⏳ 待清理' || curVal === '⏳ Quarantine') {
      const nextDefaultTitle = lang === 'en' ? '⏳ Quarantine' : '⏳ 待清理';
      qTitleInput.value = nextDefaultTitle;
      currentSettings.quarantineGroupTitle = nextDefaultTitle;
    }
  }

  // 根据当前密码框可见态恢复按钮文本
  const keyInput = document.getElementById('txtAiApiKey');
  const keyVisBtn = document.getElementById('btnToggleKeyVis');
  if (keyInput && keyVisBtn) {
    keyVisBtn.textContent = keyInput.type === 'password' ? otr('optBtnShowKey') : otr('optBtnHideKey');
  }

  renderColorPicker(currentSettings.quarantineGroupColor || 'orange');
  renderDomainRules();
  renderExemptDomains();
  renderFetchedModelsUI();

  const bInfo = detectBrowserInfo();
  const scHint = document.getElementById('browserShortcutsHint');
  if (scHint) {
    scHint.textContent = otr('optShortcutsHint', { url: bInfo.shortcutsUrl });
  }

  const mcpBadge = document.getElementById('optMcpConnBadge');
  if (mcpBadge) {
    if (lastMcpConnected) {
      mcpBadge.textContent = otr('optMcpConnected');
      mcpBadge.style.color = 'var(--accent-keep)';
    } else {
      mcpBadge.textContent =
        currentSettings.aiConfig?.enableLocalMcpBridge !== false
          ? otr('optMcpWaiting')
          : otr('optMcpDisabled');
      mcpBadge.style.color = '';
    }
  }

  const backupSummary = document.getElementById('backupSummaryText');
  if (backupSummary) {
    backupSummary.textContent = otr('optBackupSummary', {
      stash: lastStashCount,
      snaps: lastSnapshotCount
    });
  }
}

function populateForm(settings, stashCount = 0, mcpConnected = false, snapshotCount = 0) {
  currentSettings = structuredClone(settings);
  lastStashCount = stashCount;
  lastMcpConnected = mcpConnected;
  lastSnapshotCount = snapshotCount;

  applyThemeUI(settings.theme);

  const langSel = document.getElementById('selUiLanguage');
  if (langSel) langSel.value = settings.uiLanguage || 'auto';

  document.getElementById('numNormalHours').value = settings.normalStaleHours ?? 24;
  document.getElementById('numSearchHours').value = settings.searchStaleHours ?? 2;
  document.getElementById('numUndoRetentionDays').value = settings.undoRetentionDays ?? 7;
  document.getElementById('selQuarantineMemoryMode').value =
    settings.quarantineMemoryMode === 'discard-to-disk' ? 'discard-to-disk' : 'keep-in-memory';
  document.getElementById('txtQuarantineTitle').value = settings.quarantineGroupTitle || '⏳ 待清理';
  document.getElementById('chkAutoQuarantine').checked = settings.autoQuarantine !== false;
  document.getElementById('chkProtectGroups').checked = settings.protectExistingGroups !== false;
  document.getElementById('chkFreezeReview').checked = settings.freezeQuarantineOnInspect !== false;
  document.getElementById('chkExcludeActiveMedia').checked =
    settings.excludePinned !== false && settings.excludeAudible !== false;
  document.getElementById('chkAutoJoinExisting').checked = settings.autoJoinExistingGroups !== false;
  document.getElementById('numMinClusterSize').value = settings.minClusterSize ?? 3;
  document.getElementById('chkAutoCreateClusters').checked = Boolean(settings.autoCreateNewClusterGroups);

  document.getElementById('txtAiBaseUrl').value = settings.aiConfig?.baseUrl || '';
  document.getElementById('txtAiModel').value = settings.aiConfig?.model || '';
  document.getElementById('txtAiApiKey').value = settings.aiConfig?.apiKey || '';
  document.getElementById('selReasoningEffort').value = settings.aiConfig?.reasoningEffort || 'high';
  document.getElementById('numAiTimeoutSec').value = settings.aiConfig?.timeoutSeconds || 600;
  document.getElementById('chkEnableMcpBridge').checked = Boolean(settings.aiConfig?.enableLocalMcpBridge);

  applyOptionsLanguageUI();
}

async function saveSettingsNow(toastText = '') {
  currentSettings = collectFormSettings();
  if (currentSettings.aiConfig?.baseUrl && currentSettings.aiConfig?.model) {
    await ensureOriginPermissionForUrl(currentSettings.aiConfig.baseUrl);
  }
  await sendRpc('UPDATE_SETTINGS', { settingsPatch: currentSettings });
  applyOptionsLanguageUI();
  showToast(toastText || otr('optToastSaved'));
}

function bindOptionsEvents() {
  document.getElementById('selUiLanguage')?.addEventListener('change', async (e) => {
    currentSettings.domainRules = collectRulesFromDom();
    currentSettings.exemptDomainPatterns = collectExemptDomainsFromDom();
    currentSettings.uiLanguage = e.target.value;
    applyOptionsLanguageUI();
    await sendRpc('UPDATE_SETTINGS', { settingsPatch: { uiLanguage: currentSettings.uiLanguage } });
    showToast(otr('optToastLangUpdated'));
  });

  document.getElementById('btnAddExemptDomain')?.addEventListener('click', () => {
    currentSettings.exemptDomainPatterns = collectExemptDomainsFromDom();
    currentSettings.exemptDomainPatterns.push({
      id: `exempt_${Date.now()}`,
      pattern: '',
      note: '',
      enabled: true
    });
    renderExemptDomains();
  });

  document.getElementById('exemptDomainsContainer')?.addEventListener('click', (e) => {
    const delBtn = e.target.closest('.btn-del-exempt');
    if (!delBtn) return;
    currentSettings.exemptDomainPatterns = collectExemptDomainsFromDom();
    const idx = Number(delBtn.dataset.delExemptIndex);
    currentSettings.exemptDomainPatterns.splice(idx, 1);
    renderExemptDomains();
  });

  document.getElementById('themePickerGroup').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-theme-pick]');
    if (!btn) return;
    currentSettings.theme = btn.dataset.themePick;
    applyThemeUI(currentSettings.theme);
    await sendRpc('UPDATE_SETTINGS', { settingsPatch: { theme: currentSettings.theme } });
    showToast(otr('optToastThemeSwitched'));
  });

  document.getElementById('quarantineColorPicker').addEventListener('click', (e) => {
    const dot = e.target.closest('[data-color-key]');
    if (!dot) return;
    currentSettings.quarantineGroupColor = dot.dataset.colorKey;
    renderColorPicker(currentSettings.quarantineGroupColor);
  });

  document.getElementById('btnAddRule').addEventListener('click', () => {
    currentSettings.domainRules = collectRulesFromDom();
    currentSettings.domainRules.push({
      id: `rule_${Date.now()}`,
      pattern: '',
      targetGroupTitle: '',
      enabled: true
    });
    renderDomainRules();
  });

  document.getElementById('domainRulesContainer').addEventListener('click', (e) => {
    const delBtn = e.target.closest('.btn-del-rule');
    if (!delBtn) return;
    currentSettings.domainRules = collectRulesFromDom();
    const idx = Number(delBtn.dataset.delIndex);
    currentSettings.domainRules.splice(idx, 1);
    renderDomainRules();
  });

  document.getElementById('btnExtractFromGroups').addEventListener('click', async () => {
    try {
      currentSettings.domainRules = collectRulesFromDom();
      const resp = await sendRpc('EXTRACT_DOMAIN_RULES');
      const existingKeys = new Set(
        currentSettings.domainRules.map((r) => `${r.pattern.toLowerCase()}->${r.targetGroupTitle.toLowerCase()}`)
      );
      let added = 0;
      for (const r of resp.rules || []) {
        const key = `${r.pattern.toLowerCase()}->${r.targetGroupTitle.toLowerCase()}`;
        if (!existingKeys.has(key)) {
          currentSettings.domainRules.push(r);
          existingKeys.add(key);
          added += 1;
        }
      }
      renderDomainRules();
      if (added > 0) {
        await saveSettingsNow(otr('optToastExtractedCount', { count: added }));
      } else {
        showToast(otr('optToastExtractedNone'));
      }
    } catch (err) {
      showToast(err.message || otr('rpcErrorDefault'));
    }
  });

  document.getElementById('aiPresetButtons').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset]');
    if (!btn) return;
    const presetKey = btn.dataset.preset;
    const preset = AI_PROVIDER_PRESETS[presetKey];
    if (!preset) return;
    document.getElementById('txtAiBaseUrl').value = preset.baseUrl;
    const modelInput = document.getElementById('txtAiModel');
    const isEn = optLang() === 'en';
    const enPlaceholders = {
      newapi: 'gpt-4o or click Fetch Models',
      volcengine: 'deepseek-v3-250324 or ep-xxxx',
      deepseek: 'deepseek-reasoner',
      ollama: 'qwen2.5:7b'
    };
    modelInput.placeholder = isEn ? (enPlaceholders[presetKey] || preset.placeholderModel) : preset.placeholderModel;
    const labelKey = PRESET_LABEL_I18N_MAP[presetKey];
    showToast(otr('optToastPresetApplied', { label: labelKey ? otr(labelKey) : preset.label }));
  });

  document.getElementById('btnToggleKeyVis').addEventListener('click', (e) => {
    const input = document.getElementById('txtAiApiKey');
    const isPwd = input.type === 'password';
    input.type = isPwd ? 'text' : 'password';
    e.currentTarget.textContent = isPwd ? otr('optBtnHideKey') : otr('optBtnShowKey');
  });

  // 自动拉取 /models 模型列表
  document.getElementById('btnFetchModels').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = otr('optBtnFetchingModels');
    try {
      const draft = collectFormSettings();
      if (draft.aiConfig?.baseUrl) {
        const perm = await ensureOriginPermissionForUrl(draft.aiConfig.baseUrl);
        if (!perm.granted) {
          throw new Error(otr('optToastPermNeeded'));
        }
      }
      const resp = await sendRpc('FETCH_AI_MODELS', { aiConfig: draft.aiConfig });
      currentSettings.aiConfig.fetchedModels = resp.models || [];
      modelFilterKeyword = '';
      document.getElementById('txtFilterModels').value = '';
      const modelInput = document.getElementById('txtAiModel');
      if (!modelInput.value.trim() && currentSettings.aiConfig.fetchedModels.length > 0) {
        modelInput.value = currentSettings.aiConfig.fetchedModels[0];
      }
      renderFetchedModelsUI();
      showToast(otr('optToastModelsFetched', { count: currentSettings.aiConfig.fetchedModels.length }));
    } catch (err) {
      showToast(err.message || otr('optToastModelsFetchFail'));
    } finally {
      btn.disabled = false;
      btn.textContent = otr('optBtnFetchModels');
    }
  });

  // 模型关键词过滤与点击写入输入框
  document.getElementById('txtFilterModels').addEventListener('input', (e) => {
    modelFilterKeyword = e.target.value;
    renderFetchedModelsUI();
  });

  document.getElementById('modelChipsContainer').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-pick-model]');
    if (!chip) return;
    document.getElementById('txtAiModel').value = chip.dataset.pickModel;
    renderFetchedModelsUI();
    showToast(otr('optToastModelPicked', { model: chip.dataset.pickModel }));
  });

  document.getElementById('txtAiModel').addEventListener('input', () => {
    renderFetchedModelsUI();
  });

  document.getElementById('btnSaveAllSettings').addEventListener('click', async () => {
    try {
      await saveSettingsNow();
    } catch (err) {
      showToast(err.message || otr('rpcErrorDefault'));
    }
  });

  document.getElementById('btnTestAiConn').addEventListener('click', async () => {
    const box = document.getElementById('aiTestResultBox');
    box.className = 'status-box show';
    box.style.color = 'var(--text-secondary)';
    box.textContent = otr('optTestingAi');
    try {
      const draft = collectFormSettings();
      if (draft.aiConfig?.baseUrl) {
        const perm = await ensureOriginPermissionForUrl(draft.aiConfig.baseUrl);
        if (!perm.granted) {
          throw new Error(otr('optToastPermNeeded'));
        }
      }
      const resp = await sendRpc('TEST_AI_CONNECTION', { aiConfig: draft.aiConfig });
      box.style.color = 'var(--accent-keep)';
      box.textContent = otr('optTestAiOk', {
        model: resp.result.modelUsed,
        effort: resp.result.effortUsed,
        ms: resp.result.latencyMs
      });
    } catch (err) {
      box.style.color = 'var(--accent-danger)';
      box.textContent = otr('optTestAiFail', { err: err.message });
    }
  });

  // 一键复制 MCP 配置 JSON
  document.getElementById('btnCopyMcpConfig').addEventListener('click', async () => {
    const text = document.getElementById('mcpConfigJsonPre').textContent;
    try {
      await navigator.clipboard.writeText(text);
      showToast(otr('optToastMcpCopied'));
    } catch {
      showToast(otr('optToastMcpCopyManual'));
    }
  });

  document.getElementById('btnExportBackup').addEventListener('click', async () => {
    try {
      const resp = await sendRpc('EXPORT_BACKUP');
      const blob = new Blob([resp.jsonText], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `tabpulse-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast(otr('optToastBackupExported'));
    } catch (err) {
      showToast(err.message || otr('rpcErrorDefault'));
    }
  });

  const fileInput = document.getElementById('fileImportInput');
  document.getElementById('btnImportBackup').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const resp = await sendRpc('IMPORT_BACKUP', { jsonText: text });
      populateForm(resp.settings, resp.stashCount, false, resp.snapshotCount || 0);
      showToast(otr('optToastBackupImported', { stash: resp.stashCount, snaps: resp.snapshotCount || 0 }));
    } catch (err) {
      showToast(otr('optToastImportFailed', { err: err.message }));
    } finally {
      fileInput.value = '';
    }
  });

  if (isExtensionEnv && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener(async (msg) => {
      if (msg?.type === 'TABPULSE_REFRESH' && msg.reason === 'settings_updated') {
        try {
          const resp = await sendRpc('GET_SETTINGS_STATE');
          const nextLang = resp.data.settings?.uiLanguage || 'auto';
          const nextTheme = resp.data.settings?.theme || 'warm-paper';
          let changed = false;
          if (currentSettings.uiLanguage !== nextLang) {
            currentSettings.uiLanguage = nextLang;
            const sel = document.getElementById('selUiLanguage');
            if (sel) sel.value = nextLang;
            changed = true;
          }
          if (currentSettings.theme !== nextTheme) {
            currentSettings.theme = nextTheme;
            applyThemeUI(nextTheme);
          }
          if (changed) applyOptionsLanguageUI();
        } catch {
          // ignore
        }
      }
    });
  }
}

async function initOptions() {
  const verBadge = document.getElementById('optExtVersionBadge');
  if (verBadge && typeof chrome !== 'undefined' && chrome.runtime?.getManifest) {
    const ver = chrome.runtime.getManifest()?.version;
    if (ver) verBadge.textContent = `v${ver}`;
  }
  bindOptionsEvents();
  try {
    const resp = await sendRpc('GET_SETTINGS_STATE');
    const params = new URLSearchParams(window.location.search);
    const urlTheme = params.get('theme');
    if (urlTheme) resp.data.settings.theme = urlTheme;
    populateForm(
      resp.data.settings,
      resp.data.stashCount,
      resp.data.mcpConnected,
      resp.data.snapshotCount || 0
    );
  } catch (err) {
    populateForm(DEFAULT_SETTINGS, 0, false);
    showToast(err.message || otr('loadErrorDefault'));
  }
}

initOptions();
