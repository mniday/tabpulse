/**
 * TabPulse 标签管家 - 高性能噪音快筛引擎 (直接复用 URL 单次解析缓存)
 */
import { DEFAULT_SETTINGS } from './constants.js';
import { getParsedUrlBundle } from './url-utils.js';

export function scanNoiseTabs({
  tabs = [],
  idleMetasByTabId = {},
  settings = DEFAULT_SETTINGS,
  quarantineGroupId = -1
}) {
  const stripTracking = settings.stripTrackingParamsOnDedupe !== false;
  const includeGrouped = Boolean(settings.includeGroupedInDedupe);

  const urlBuckets = new Map();
  const expiredSearchTabs = [];
  const blankTabs = [];

  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    if (!tab || typeof tab.id !== 'number') continue;
    if (tab.pinned || tab.audible) continue;

    const bundle = getParsedUrlBundle(tab.url || '');
    if (bundle.isNewTab) {
      if (!tab.active) blankTabs.push(tab);
      continue;
    }
    if (bundle.isInternal) continue;

    const meta = idleMetasByTabId[tab.id];
    const hasProtectedGroup =
      typeof tab.groupId === 'number' &&
      tab.groupId > -1 &&
      tab.groupId !== quarantineGroupId;

    if (!hasProtectedGroup && meta?.isSearch && meta?.isOverdue && !tab.active) {
      expiredSearchTabs.push(tab);
    }

    if (hasProtectedGroup && !includeGrouped) continue;
    const normUrl = stripTracking ? bundle.normStripped : bundle.normUnstripped;
    if (!normUrl) continue;

    let bucket = urlBuckets.get(normUrl);
    if (!bucket) {
      bucket = [];
      urlBuckets.set(normUrl, bucket);
    }
    bucket.push(tab);
  }

  const duplicateGroups = [];
  const duplicateCloseIds = [];

  for (const [normUrl, groupTabs] of urlBuckets.entries()) {
    if (groupTabs.length < 2) continue;

    groupTabs.sort((a, b) => {
      if (a.active && !b.active) return -1;
      if (!a.active && b.active) return 1;
      const tsA = idleMetasByTabId[a.id]?.lastAccessedAt || a.lastAccessed || 0;
      const tsB = idleMetasByTabId[b.id]?.lastAccessedAt || b.lastAccessed || 0;
      return tsB - tsA;
    });

    const keepTab = groupTabs[0];
    const removeTabs = groupTabs.slice(1);
    for (let i = 0; i < removeTabs.length; i++) {
      duplicateCloseIds.push(removeTabs[i].id);
    }

    duplicateGroups.push({
      normUrl,
      title: keepTab.title || normUrl,
      keepTab,
      removeTabs
    });
  }

  const expiredSearchIds = expiredSearchTabs.map((t) => t.id);
  const blankTabIds = blankTabs.map((t) => t.id);
  const uniqueQuickCleanIds = [
    ...new Set([...duplicateCloseIds, ...expiredSearchIds, ...blankTabIds])
  ];

  return {
    duplicateGroups,
    duplicateCloseIds,
    expiredSearchTabs,
    expiredSearchIds,
    blankTabs,
    blankTabIds,
    uniqueQuickCleanIds,
    totalNoiseCount: uniqueQuickCleanIds.length
  };
}
