import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeUrlForDedupe,
  detectSearchPage
} from '../src/shared/url-utils.js';
import { scanNoiseTabs } from '../src/shared/dedupe.js';
import {
  createInitialState,
  exportBackupPayload,
  importBackupPayload
} from '../src/shared/storage.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('URL 去重规范化：剥离 utm/spm 追踪参数，但严格保留 SPA 前端路由 hash (#/path)', () => {
  const u1 = normalizeUrlForDedupe('https://github.com/n8n-io/n8n/?utm_source=google&spm=123#readme');
  const u2 = normalizeUrlForDedupe('https://github.com/n8n-io/n8n');
  assert.equal(u1, u2);

  // SPA Hash 路由不同页面绝不能误判为重复页
  const spa1 = normalizeUrlForDedupe('http://192.168.1.10:5678/#/workflows');
  const spa2 = normalizeUrlForDedupe('http://192.168.1.10:5678/#/executions');
  assert.notEqual(spa1, spa2);
});

test('搜索引擎识别与噪音快筛：精准合并重复页（保留当前激活或最新访问页）并汇总超时搜索页', () => {
  assert.equal(detectSearchPage('https://www.baidu.com/s?wd=TypeScript').query, 'TypeScript');
  assert.equal(detectSearchPage('https://search.bilibili.com/all?keyword=WebAssembly').isSearch, true);

  const tabs = [
    { id: 1, url: 'https://docs.n8n.io/code/?utm_medium=share', title: 'Code Node', groupId: -1, active: false },
    { id: 2, url: 'https://docs.n8n.io/code', title: 'Code Node', groupId: -1, active: true },
    { id: 3, url: 'https://www.google.com/search?q=edge+sidepanel', title: 'edge sidepanel', groupId: -1, active: false },
    // 受保护组内的页面默认不参与一键快扫清理
    { id: 4, url: 'https://docs.n8n.io/code', title: 'Code Node in n8 group', groupId: 10, active: false }
  ];

  const idleMetasByTabId = {
    1: { lastAccessedAt: 1000, isSearch: false, isOverdue: false },
    2: { lastAccessedAt: 2000, isSearch: false, isOverdue: false },
    3: { lastAccessedAt: 500, isSearch: true, isOverdue: true },
    4: { lastAccessedAt: 800, isSearch: false, isOverdue: true }
  };

  const report = scanNoiseTabs({
    tabs,
    idleMetasByTabId,
    quarantineGroupId: 99
  });

  assert.equal(report.duplicateGroups.length, 1);
  assert.equal(report.duplicateGroups[0].keepTab.id, 2);
  assert.deepEqual(report.duplicateCloseIds, [1]);
  assert.deepEqual(report.expiredSearchIds, [3]);
  assert.deepEqual(report.uniqueQuickCleanIds.sort(), [1, 3]);
});

test('备份导出导入：自动脱敏 API Key 并无损恢复暂存箱与规则', () => {
  const initial = createInitialState();
  initial.settings.normalStaleHours = 36;
  initial.settings.aiConfig.apiKey = 'sk-secret-do-not-export';
  initial.stashItems = [
    { id: 's1', title: 'MDN Web Extensions Guide', url: 'https://developer.mozilla.org/docs/Mozilla/Add-ons/WebExtensions', savedAt: 123456 }
  ];

  const exportedJson = exportBackupPayload(initial);
  assert.equal(exportedJson.includes('sk-secret-do-not-export'), false);

  const fresh = createInitialState();
  fresh.settings.aiConfig.apiKey = 'sk-local-existing';
  const restored = importBackupPayload(exportedJson, fresh);

  assert.equal(restored.settings.normalStaleHours, 36);
  assert.equal(restored.settings.aiConfig.apiKey, 'sk-local-existing');
  assert.equal(restored.stashItems.length, 1);
  assert.equal(restored.stashItems[0].title, 'MDN Web Extensions Guide');
});

test('扩展工程静态完整性检查：manifest.json、图标 PNG 头、页面引用路径全部有效', () => {
  const manifestPath = path.join(ROOT, 'manifest.json');
  assert.equal(fs.existsSync(manifestPath), true);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);

  const requiredFiles = [
    manifest.background.service_worker,
    manifest.side_panel.default_path,
    manifest.options_page,
    ...Object.values(manifest.icons),
    'src/styles/themes.css',
    'src/styles/components.css',
    'src/sidepanel/sidepanel.js',
    'src/options/options.js'
  ];

  for (const rel of requiredFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `缺少必要文件: ${rel}`);
  }

  // 验证 4 个尺寸图标均为合法 PNG 文件
  for (const iconRel of Object.values(manifest.icons)) {
    const buf = fs.readFileSync(path.join(ROOT, iconRel));
    assert.equal(buf[0], 0x89);
    assert.equal(buf.toString('ascii', 1, 4), 'PNG');
  }
});
