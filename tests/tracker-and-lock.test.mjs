import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bootstrapTabs,
  recordTabActivation,
  unlockAndRefreshTab,
  computeIdleMeta,
  formatIdleDuration
} from '../src/shared/tracker.js';
import { DEFAULT_SETTINGS } from '../src/shared/constants.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

test('首次安装时直接从浏览器原生 tab.lastAccessed 还原真实历史闲置时间', () => {
  const tabs = [
    { id: 1, url: 'https://react.dev/learn', active: false, lastAccessed: NOW - 78 * HOUR },
    { id: 2, url: 'https://docs.n8n.io/workflows', active: true, lastAccessed: NOW - 10 * HOUR }
  ];

  const { tabTimestamps, urlTimestampCache } = bootstrapTabs({
    tabs,
    storedTimestamps: {},
    urlTimestampCache: {},
    now: NOW
  });

  assert.equal(tabTimestamps[1].lastAccessedAt, NOW - 78 * HOUR);
  assert.equal(tabTimestamps[2].lastAccessedAt, NOW);
  assert.equal(urlTimestampCache['https://react.dev/learn'], NOW - 78 * HOUR);
});

test('Edge 关闭重启后通过 urlTimestampCache 延续真实自然闲置时长（即使新 tabId 变化）', () => {
  const cachedUrl = 'https://www.zhihu.com/question/12345';
  const tabsAfterRestart = [
    { id: 901, url: `${cachedUrl}?utm_source=edge`, active: false, discarded: true, lastAccessed: 0 }
  ];

  const { tabTimestamps } = bootstrapTabs({
    tabs: tabsAfterRestart,
    storedTimestamps: {},
    urlTimestampCache: { [cachedUrl]: NOW - 36 * HOUR },
    now: NOW
  });

  assert.equal(tabTimestamps[901].lastAccessedAt, NOW - 36 * HOUR);
});

test('超期判定：普通页 24h、搜索页 2h，且严密保护已有手动业务组与音视频/固定页', () => {
  const quarantineGroupId = 99;

  // 1. 搜索结果页满 2.5 小时 -> 应进入待清理组
  const searchTab = {
    id: 10,
    url: 'https://www.google.com/search?q=react+server+components',
    groupId: -1,
    active: false,
    pinned: false,
    audible: false
  };
  const searchMeta = computeIdleMeta({
    tab: searchTab,
    record: { lastAccessedAt: NOW - 2.5 * HOUR },
    settings: DEFAULT_SETTINGS,
    quarantineGroupId,
    now: NOW
  });
  assert.equal(searchMeta.isSearch, true);
  assert.equal(searchMeta.shouldQuarantine, true);

  // 2. 普通未分组网页 5 小时（未满 24h） -> 不进待清理组
  const freshNormalTab = {
    id: 11,
    url: 'https://github.com/n8n-io/n8n',
    groupId: -1,
    active: false
  };
  const normal5hMeta = computeIdleMeta({
    tab: freshNormalTab,
    record: { lastAccessedAt: NOW - 5 * HOUR },
    settings: DEFAULT_SETTINGS,
    quarantineGroupId,
    now: NOW
  });
  assert.equal(normal5hMeta.shouldQuarantine, false);

  // 3. 在用户现有业务组（如 Monitoring groupId=3）内即使 120 小时未看 -> 受保护绝不移入待清理组
  const groupedTab = {
    id: 12,
    url: 'http://192.168.1.10:3000/dashboard',
    groupId: 3,
    active: false
  };
  const groupedMeta = computeIdleMeta({
    tab: groupedTab,
    record: { lastAccessedAt: NOW - 120 * HOUR },
    settings: DEFAULT_SETTINGS,
    quarantineGroupId,
    now: NOW
  });
  assert.equal(groupedMeta.isProtectedGroup, true);
  assert.equal(groupedMeta.isOverdue, true);
  assert.equal(groupedMeta.shouldQuarantine, false);

  // 4. 正在播放音频的散落页即使超期 -> 不移入待清理组
  const audibleTab = {
    id: 13,
    url: 'https://y.qq.com/n/ryqq/player',
    groupId: -1,
    active: false,
    audible: true
  };
  const audibleMeta = computeIdleMeta({
    tab: audibleTab,
    record: { lastAccessedAt: NOW - 40 * HOUR },
    settings: DEFAULT_SETTINGS,
    quarantineGroupId,
    now: NOW
  });
  assert.equal(audibleMeta.shouldQuarantine, false);
});

test('审阅锁定状态机：切过去看一眼绝不刷新闲置时间，点 [K 留着用] 才解锁重置为当前时间', () => {
  const originalTs = NOW - 80 * HOUR;
  const reviewLockSet = new Set([55]);
  let tabTimestamps = {
    55: { lastAccessedAt: originalTs, firstSeenAt: originalTs, url: 'https://example.com/doc' }
  };
  let urlTimestampCache = { 'https://example.com/doc': originalTs };

  // 审阅模式下激活查看标签 55
  const actRes = recordTabActivation({
    tabId: 55,
    tabUrl: 'https://example.com/doc',
    tabTimestamps,
    urlTimestampCache,
    reviewLockSet,
    isQuarantined: true,
    freezeQuarantineOnInspect: true,
    now: NOW
  });

  assert.equal(actRes.locked, true);
  assert.equal(actRes.updated, false);
  assert.equal(actRes.tabTimestamps[55].lastAccessedAt, originalTs);

  // 点击 [K 留着用] 解锁并刷新时间
  const keepRes = unlockAndRefreshTab({
    tabId: 55,
    tabUrl: 'https://example.com/doc',
    tabTimestamps: actRes.tabTimestamps,
    urlTimestampCache: actRes.urlTimestampCache,
    reviewLockSet,
    now: NOW + 5000
  });

  assert.equal(reviewLockSet.has(55), false);
  assert.equal(keepRes.tabTimestamps[55].lastAccessedAt, NOW + 5000);
  assert.equal(keepRes.urlTimestampCache['https://example.com/doc'], NOW + 5000);

  const fmt = formatIdleDuration(86 * HOUR);
  assert.equal(fmt.heatLevel, 'cold');
  assert.equal(fmt.text, '3天14小时');
});
