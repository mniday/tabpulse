/**
 * TabPulse 标签管家 - 高性能闲置计时引擎（写时复制 Copy-on-Write + 零冗余解析）
 */
import { HEAT_THRESHOLDS_MS, DEFAULT_SETTINGS } from './constants.js';
import { getParsedUrlBundle, matchesRulePattern } from './url-utils.js';

export function findMatchingExemptPattern(tab, exemptDomainPatterns = []) {
  if (!tab || !Array.isArray(exemptDomainPatterns) || exemptDomainPatterns.length === 0) {
    return null;
  }
  for (let i = 0; i < exemptDomainPatterns.length; i++) {
    const entry = exemptDomainPatterns[i];
    if (!entry || entry.enabled === false || !entry.pattern) continue;
    if (matchesRulePattern(tab, entry.pattern)) {
      return entry.pattern;
    }
  }
  return null;
}

export function formatIdleDuration(idleMs, lang = 'zh-CN') {
  const safeMs = Math.max(0, Number(idleMs) || 0);
  const minutes = (safeMs / 60_000) | 0;
  const hours = (safeMs / 3_600_000) | 0;
  const days = (safeMs / 86_400_000) | 0;
  const isEn = lang === 'en';

  let heatLevel = 'fresh';
  if (safeMs >= HEAT_THRESHOLDS_MS.STALE_MAX) {
    heatLevel = 'cold';
  } else if (safeMs >= HEAT_THRESHOLDS_MS.WARM_MAX) {
    heatLevel = 'stale';
  } else if (safeMs >= HEAT_THRESHOLDS_MS.FRESH_MAX) {
    heatLevel = 'warm';
  }

  if (minutes < 1) {
    return { text: isEn ? 'just now' : '刚刚打开', compact: '<1m', heatLevel };
  }
  if (minutes < 60) {
    return { text: isEn ? `${minutes}m ago` : `${minutes}分钟前`, compact: `${minutes}m`, heatLevel };
  }
  if (hours < 24) {
    const remMin = minutes % 60;
    const compact = remMin >= 30 ? `${hours}.5h` : `${hours}h`;
    return { text: isEn ? `${hours}h ago` : `${hours}小时前`, compact, heatLevel };
  }
  const remHours = hours % 24;
  if (remHours === 0) {
    return { text: isEn ? `${days}d ago` : `${days}天前`, compact: `${days}d`, heatLevel };
  }
  return {
    text: isEn ? `${days}d ${remHours}h` : `${days}天${remHours}小时`,
    compact: `${days}d ${remHours}h`,
    heatLevel
  };
}

/**
 * 首次安装、重启浏览器或同步新标签时的时间戳校准
 * 采用写时复制（Copy-on-Write）：当 urlTimestampCache 无新增变更时不克隆上千条历史缓存字典
 */
export function bootstrapTabs({
  tabs = [],
  storedTimestamps = {},
  urlTimestampCache = {},
  reviewLockSet = new Set(),
  now = Date.now()
}) {
  const nextTabTimestamps = {};
  let nextUrlCache = urlTimestampCache;
  let urlCacheCloned = false;

  const setUrlCache = (key, val) => {
    if (nextUrlCache[key] === val) return;
    if (!urlCacheCloned) {
      nextUrlCache = { ...urlTimestampCache };
      urlCacheCloned = true;
    }
    nextUrlCache[key] = val;
  };

  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    if (!tab || typeof tab.id !== 'number') continue;

    const rawUrl = tab.url || '';
    const bundle = getParsedUrlBundle(rawUrl);
    const normUrl = bundle.normStripped;
    const prevByTab = storedTimestamps[tab.id];
    const isLocked = reviewLockSet.has(tab.id);

    let lastAccessedAt = now;
    let firstSeenAt = prevByTab?.firstSeenAt || now;

    if (tab.active && !isLocked) {
      lastAccessedAt = now;
    } else if (prevByTab && typeof prevByTab.lastAccessedAt === 'number') {
      lastAccessedAt = prevByTab.lastAccessedAt;
    } else if (normUrl && typeof nextUrlCache[normUrl] === 'number') {
      lastAccessedAt = nextUrlCache[normUrl];
    } else if (typeof tab.lastAccessed === 'number' && tab.lastAccessed > 0) {
      lastAccessedAt = tab.lastAccessed < now ? tab.lastAccessed : now;
      if (lastAccessedAt < firstSeenAt) firstSeenAt = lastAccessedAt;
    }

    if (
      prevByTab &&
      prevByTab.lastAccessedAt === lastAccessedAt &&
      prevByTab.firstSeenAt === firstSeenAt &&
      prevByTab.url === rawUrl
    ) {
      nextTabTimestamps[tab.id] = prevByTab;
    } else {
      nextTabTimestamps[tab.id] = {
        lastAccessedAt,
        firstSeenAt,
        url: rawUrl
      };
    }

    if (normUrl && !bundle.isInternal) {
      const existingCached = nextUrlCache[normUrl];
      if (
        typeof existingCached !== 'number' ||
        (tab.active && !isLocked && Math.abs(lastAccessedAt - existingCached) >= 2000)
      ) {
        setUrlCache(normUrl, lastAccessedAt);
      }
    }
  }

  return {
    tabTimestamps: nextTabTimestamps,
    urlTimestampCache: nextUrlCache
  };
}

export function recordTabActivation({
  tabId,
  tabUrl = '',
  tabTimestamps = {},
  urlTimestampCache = {},
  reviewLockSet = new Set(),
  isQuarantined = false,
  freezeQuarantineOnInspect = true,
  now = Date.now()
}) {
  const existing = tabTimestamps[tabId];
  const shouldFreeze = reviewLockSet.has(tabId) || (isQuarantined && freezeQuarantineOnInspect);

  if (shouldFreeze && existing && typeof existing.lastAccessedAt === 'number') {
    return {
      updated: false,
      locked: true,
      tabTimestamps: {
        ...tabTimestamps,
        [tabId]: {
          ...existing,
          lastInspectedDuringReviewAt: now
        }
      },
      urlTimestampCache
    };
  }

  const finalUrl = tabUrl || existing?.url || '';
  const bundle = getParsedUrlBundle(finalUrl);
  const normUrl = bundle.normStripped;

  const nextRecord = {
    lastAccessedAt: now,
    firstSeenAt: existing?.firstSeenAt || now,
    url: finalUrl
  };

  let nextUrlCache = urlTimestampCache;
  if (normUrl && !bundle.isInternal && urlTimestampCache[normUrl] !== now) {
    nextUrlCache = { ...urlTimestampCache, [normUrl]: now };
  }

  return {
    updated: true,
    locked: false,
    tabTimestamps: {
      ...tabTimestamps,
      [tabId]: nextRecord
    },
    urlTimestampCache: nextUrlCache
  };
}

export function recordTabUrlChange({
  tabId,
  tabUrl = '',
  tabTimestamps = {},
  urlTimestampCache = {},
  isActive = false,
  isReviewLocked = false,
  now = Date.now()
}) {
  const existing = tabTimestamps[tabId];
  const prevBundle = getParsedUrlBundle(existing?.url || '');
  const nextBundle = getParsedUrlBundle(tabUrl || '');

  if (existing && prevBundle.normStripped === nextBundle.normStripped && !isActive) {
    return { tabTimestamps, urlTimestampCache };
  }

  const ts = isReviewLocked && existing ? existing.lastAccessedAt : now;
  const nextTabTimestamps = {
    ...tabTimestamps,
    [tabId]: {
      lastAccessedAt: ts,
      firstSeenAt: existing?.firstSeenAt || now,
      url: tabUrl
    }
  };

  let nextUrlCache = urlTimestampCache;
  if (nextBundle.normStripped && !nextBundle.isInternal && !isReviewLocked && urlTimestampCache[nextBundle.normStripped] !== ts) {
    nextUrlCache = { ...urlTimestampCache, [nextBundle.normStripped]: ts };
  }

  return {
    tabTimestamps: nextTabTimestamps,
    urlTimestampCache: nextUrlCache
  };
}

export function unlockAndRefreshTab({
  tabId,
  tabUrl = '',
  tabTimestamps = {},
  urlTimestampCache = {},
  reviewLockSet = new Set(),
  now = Date.now()
}) {
  reviewLockSet.delete(tabId);
  const existing = tabTimestamps[tabId];
  const finalUrl = tabUrl || existing?.url || '';
  const bundle = getParsedUrlBundle(finalUrl);

  const nextTabTimestamps = {
    ...tabTimestamps,
    [tabId]: {
      lastAccessedAt: now,
      firstSeenAt: existing?.firstSeenAt || now,
      url: finalUrl
    }
  };

  let nextUrlCache = urlTimestampCache;
  if (bundle.normStripped && !bundle.isInternal && urlTimestampCache[bundle.normStripped] !== now) {
    nextUrlCache = { ...urlTimestampCache, [bundle.normStripped]: now };
  }

  return {
    tabTimestamps: nextTabTimestamps,
    urlTimestampCache: nextUrlCache
  };
}

export function computeIdleMeta({
  tab,
  record,
  settings = DEFAULT_SETTINGS,
  quarantineGroupId = -1,
  reviewLockSet = new Set(),
  protectedUrls = null,
  lang = 'zh-CN',
  now = Date.now()
}) {
  const fallbackTs =
    typeof tab?.lastAccessed === 'number' && tab.lastAccessed > 0
      ? (tab.lastAccessed < now ? tab.lastAccessed : now)
      : now;

  const lastAccessedAt =
    typeof record?.lastAccessedAt === 'number' ? record.lastAccessedAt : fallbackTs;
  const idleMs = now > lastAccessedAt ? now - lastAccessedAt : 0;
  const formatted = formatIdleDuration(idleMs, lang);

  const bundle = getParsedUrlBundle(tab?.url || '');
  const searchInfo = bundle.searchInfo;

  const normalHours = Math.max(0.25, Number(settings.normalStaleHours) || 24);
  const searchHours = Math.max(0.1, Number(settings.searchStaleHours) || 2);
  const thresholdMs = (searchInfo.isSearch ? searchHours : normalHours) * 3_600_000;

  const groupId = tab?.groupId;
  const hasGroup = typeof groupId === 'number' && groupId > -1;
  const isQuarantined = quarantineGroupId > -1 && groupId === quarantineGroupId;
  const isProtectedGroup = hasGroup && !isQuarantined;
  const isReviewLocked =
    reviewLockSet.has(tab?.id) ||
    Boolean(isQuarantined && settings.freezeQuarantineOnInspect);

  const internalBlocked = bundle.isInternal && !bundle.isNewTab;
  const isUrlProtected = Boolean(
    protectedUrls && bundle.normStripped && protectedUrls[bundle.normStripped]
  );
  const matchedExemptPattern = findMatchingExemptPattern(tab, settings.exemptDomainPatterns);
  const isDomainExempt = Boolean(matchedExemptPattern);
  const blockedByProtection = Boolean(
    (settings.protectExistingGroups && isProtectedGroup) || isUrlProtected || isDomainExempt
  );
  const blockedByPin = Boolean(settings.excludePinned && tab?.pinned);
  const blockedByAudio = Boolean(settings.excludeAudible && tab?.audible);

  const isOverdue = idleMs >= thresholdMs;
  const shouldQuarantine = Boolean(
    isOverdue &&
    !isQuarantined &&
    !tab?.active &&
    !internalBlocked &&
    !blockedByProtection &&
    !blockedByPin &&
    !blockedByAudio
  );

  return {
    tabId: tab?.id,
    lastAccessedAt,
    idleMs,
    idleText: formatted.text,
    compactIdleText: formatted.compact,
    heatLevel: formatted.heatLevel,
    isSearch: searchInfo.isSearch,
    searchEngine: searchInfo.engine,
    searchQuery: searchInfo.query,
    thresholdMs,
    isOverdue,
    isQuarantined,
    isProtectedGroup,
    isUrlProtected,
    isDomainExempt,
    matchedExemptPattern,
    isReviewLocked,
    shouldQuarantine
  };
}
