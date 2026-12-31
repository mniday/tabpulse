import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS } from '../src/shared/constants.js';
import { computeIdleMeta, formatIdleDuration } from '../src/shared/tracker.js';
import { clusterUngroupedTabs, categorizeQuarantineTabs } from '../src/shared/clustering.js';
import { compileApprovalPlanFromToolCalls } from '../src/shared/mcp-tools.js';
import { MESSAGES, resolveUiLanguage, t } from '../src/shared/i18n.js';
import {
  formatCategoryToMarkdown,
  formatStashToMarkdown,
  formatWindowSnapshotToMarkdown
} from '../src/shared/markdown-export.js';
import {
  createInitialState,
  exportBackupPayload,
  importBackupPayload
} from '../src/shared/storage.js';
import { detectBrowserInfo, extractOriginPattern } from '../src/shared/permissions.js';
import { packExtensionZip } from '../scripts/pack-extension.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('v2.0 补齐1：域名通配符永久免清理白名单 (exemptDomainPatterns) 超期 120h 仍豁免待清理', () => {
  const now = 1_800_000_000_000;
  const tab = {
    id: 801,
    groupId: -1,
    url: 'https://wiki.internal.company.com/architecture/roadmap',
    title: 'Internal Architecture Wiki',
    active: false,
    pinned: false,
    audible: false
  };
  const record = {
    lastAccessedAt: now - 120 * 3_600_000,
    firstSeenAt: now - 150 * 3_600_000,
    url: tab.url
  };

  // 未加白名单时应进入待清理
  const before = computeIdleMeta({
    tab,
    record,
    settings: DEFAULT_SETTINGS,
    now
  });
  assert.equal(before.shouldQuarantine, true);
  assert.equal(before.isDomainExempt, false);

  // 配置通配符白名单后永久免进待清理
  const settingsWithExempt = {
    ...DEFAULT_SETTINGS,
    exemptDomainPatterns: [
      { id: 'ex_1', pattern: '*.internal.company.com*', note: 'Company Wiki', enabled: true }
    ]
  };
  const after = computeIdleMeta({
    tab,
    record,
    settings: settingsWithExempt,
    now
  });
  assert.equal(after.isDomainExempt, true);
  assert.equal(after.matchedExemptPattern, '*.internal.company.com*');
  assert.equal(after.shouldQuarantine, false);
});

test('v2.0 补齐2：中英双语词典 100% 键值对称校验与 Markdown 链接清单导出（分类/暂存箱/整窗快照）', () => {
  const zhKeys = Object.keys(MESSAGES['zh-CN']).sort();
  const enKeys = Object.keys(MESSAGES.en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh-CN 与 en 国际化词典键集合必须 100% 对齐');

  assert.equal(resolveUiLanguage('auto', 'zh-CN'), 'zh-CN');
  assert.equal(resolveUiLanguage('auto', 'en-US'), 'en');
  assert.equal(resolveUiLanguage('en', 'zh-CN'), 'en');
  assert.equal(t('modeCategory', { count: 5 }, 'en'), '🗂 Grouped (5)');

  // 验证待清理分类导出 Markdown
  const catMd = formatCategoryToMarkdown(
    {
      title: 'AWS',
      tabs: [
        {
          title: 'EC2 [us-east-1]',
          url: 'https://console.aws.amazon.com/ec2',
          host: 'console.aws.amazon.com',
          idleMeta: { compactIdleText: '3d' }
        }
      ]
    },
    { lang: 'en' }
  );
  assert.ok(catMd.includes('## 📂 AWS (1 tabs)'));
  assert.ok(catMd.includes('[EC2 \\[us-east-1\\]](https://console.aws.amazon.com/ec2)'));

  // 验证暂存箱导出 Markdown
  const stashMd = formatStashToMarkdown(
    [{ title: 'TypeScript Handbook', url: 'https://www.typescriptlang.org/docs/', tags: ['ts', 'docs'] }],
    { lang: 'zh-CN' }
  );
  assert.ok(stashMd.includes('[TypeScript Handbook](https://www.typescriptlang.org/docs/) `#ts` `#docs`'));

  // 验证整窗会话快照导出 Markdown + 备份序列化往返
  const sampleSnapshot = {
    id: 'win_snap_1',
    name: 'Friday Dev Workspace',
    createdAt: 1_800_000_000_000,
    groupCount: 1,
    tabCount: 3,
    pinnedTabs: [{ title: 'GitHub Notifications', url: 'https://github.com/notifications' }],
    groups: [
      {
        title: 'Cloud',
        color: 'orange',
        collapsed: false,
        tabs: [{ title: 'AWS Console', url: 'https://console.aws.amazon.com/' }]
      }
    ],
    ungroupedTabs: [{ title: 'MDN Docs', url: 'https://developer.mozilla.org/' }]
  };
  const snapMd = formatWindowSnapshotToMarkdown(sampleSnapshot, { lang: 'en' });
  assert.ok(snapMd.includes('## 📍 Pinned Tabs'));
  assert.ok(snapMd.includes('## 📁 Cloud (1)'));
  assert.ok(snapMd.includes('## 📄 Ungrouped Tabs (1)'));

  const st = createInitialState();
  st.windowSnapshots = [sampleSnapshot];
  const backupJson = exportBackupPayload(st);
  const restored = importBackupPayload(backupJson, createInitialState());
  assert.equal(restored.windowSnapshots.length, 1);
  assert.equal(restored.windowSnapshots[0].name, 'Friday Dev Workspace');
});

test('v2.0 补齐3：Chrome / Edge 双栖清单、最小按需权限、官方多语言包与纯 Node 商店打包校验', () => {
  // 1. 浏览器识别与按需域名提取
  assert.equal(detectBrowserInfo('Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36').kind, 'chrome');
  assert.equal(detectBrowserInfo('Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0').kind, 'edge');
  assert.equal(
    extractOriginPattern('http://192.168.1.50:11434/v1')?.originPattern,
    'http://192.168.1.50:11434/*'
  );

  // 2. manifest.json Chrome / Edge 双栖清单、页内快捷键桥接与全局命令校验
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.homepage_url, 'https://github.com/mniday/tabpulse');
  assert.equal(manifest.minimum_chrome_version, '116');
  assert.equal(manifest.default_locale, 'zh_CN');
  assert.ok(manifest.permissions.includes('scripting'));
  assert.ok(manifest.host_permissions.includes('https://*/*'));
  assert.ok(manifest.host_permissions.includes('http://*/*'));
  assert.ok(manifest.host_permissions.includes('file://*/*'));
  assert.equal(manifest.content_scripts[0].js[0], 'src/content/review-hotkeys.js');
  assert.ok(manifest.commands['quick-search-tabs']);
  assert.ok(manifest.commands['sweep-stale-now']);

  // 3. _locales 中英消息包对齐校验
  const zhLoc = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/zh_CN/messages.json'), 'utf8'));
  const enLoc = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/en/messages.json'), 'utf8'));
  assert.deepEqual(Object.keys(zhLoc).sort(), Object.keys(enLoc).sort());

  // 4. 验证纯 Node ZIP 打包器生成的安装包头合法
  const packed = packExtensionZip();
  assert.ok(fs.existsSync(packed.outPath));
  const zipBuf = fs.readFileSync(packed.outPath);
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, '应为标准 PKZIP Local File Header');
  assert.ok(packed.fileCount >= 20);
});

test('v2.0 开源安全红线：全仓源码、配置、文档与测试零本机绝对路径或私有数据残留', () => {
  const forbiddenSubstrings = [
    ['Antigravity', '_data'].join(''),
    ['Codex', '_data'].join(''),
    ['243', '51'].join(''),
    ['router', '987'].join(''),
    ['35.90.', '95.240'].join(''),
    ['think', 'trader'].join(''),
    ['fn', 'os'].join(''),
    ['hku.', 'hk'].join(''),
    ['涪', '陵'].join('')
  ];

  function walkFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkFiles(full));
      else if (/\.(js|mjs|json|html|css|md|yml)$/i.test(entry.name)) out.push(full);
    }
    return out;
  }

  const allTextFiles = walkFiles(ROOT);
  assert.ok(allTextFiles.length >= 25);

  for (const file of allTextFiles) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    for (const forbidden of forbiddenSubstrings) {
      assert.equal(
        content.includes(forbidden),
        false,
        `开源脱敏拦截：文件 ${rel} 中仍残留本机或私有敏感词 "${forbidden}"`
      );
    }
  }
});

test('v2.0.1 修复校验：英文模式 (en) 100% 零中文 UI 残留 + 审阅台连续快捷键焦点保护架构', () => {
  const cjkRe = /[\u4e00-\u9fff]/;

  // 1. MESSAGES.en 中除切回中文的按钮短标 btnLangShort ('中') 与双语提示 btnLangTitle 外，所有英文词条必须零中文字符
  for (const [key, val] of Object.entries(MESSAGES.en)) {
    if (key === 'btnLangShort' || key === 'btnLangTitle') continue;
    assert.equal(
      cjkRe.test(val),
      false,
      `MESSAGES.en.${key} 不应包含中文字符，实际值: "${val}"`
    );
  }

  // 2. options.html 与 sidepanel.html 中所有 data-i18n* 属性必须 100% 命中合法词条键
  for (const relHtml of ['src/options/options.html', 'src/sidepanel/sidepanel.html']) {
    const html = fs.readFileSync(path.join(ROOT, relHtml), 'utf8');
    const attrMatches = [...html.matchAll(/data-i18n(?:-[a-z]+)?="([^"]+)"/g)];
    for (const m of attrMatches) {
      const i18nKey = m[1];
      assert.ok(
        Object.prototype.hasOwnProperty.call(MESSAGES.en, i18nKey),
        `${relHtml} 中的国际化键 "${i18nKey}" 在 MESSAGES.en 中未定义`
      );
    }
  }

  // 3. 底层计算引擎在 lang='en' 下输出的闲置时长、待清理智能分类标题/副标题/角标、审批动作标签全部零中文残留
  assert.equal(formatIdleDuration(15 * 86_400_000 + 20 * 3_600_000, 'en').text, '15d 20h');
  assert.equal(formatIdleDuration(25_000, 'en').text, 'just now');

  const now = 1_800_000_000_000;
  const mockTabs = [
    {
      id: 11,
      groupId: 99,
      url: 'file:///D:/projects/study-notes/math-lab.html',
      title: 'Math Visualization Lab',
      host: 'Local File',
      idleMeta: computeIdleMeta({
        tab: { id: 11, groupId: 99, url: 'file:///D:/projects/study-notes/math-lab.html', title: 'Math Visualization Lab' },
        record: { lastAccessedAt: now - 50 * 3_600_000, firstSeenAt: now - 60 * 3_600_000 },
        settings: DEFAULT_SETTINGS,
        quarantineGroupId: 99,
        lang: 'en',
        now
      })
    },
    {
      id: 12,
      groupId: 99,
      url: 'file:///D:/projects/study-notes/physics-lab.html',
      title: 'Physics Interactive Lab',
      host: 'Local File',
      idleMeta: computeIdleMeta({
        tab: { id: 12, groupId: 99, url: 'file:///D:/projects/study-notes/physics-lab.html', title: 'Physics Interactive Lab' },
        record: { lastAccessedAt: now - 40 * 3_600_000, firstSeenAt: now - 60 * 3_600_000 },
        settings: DEFAULT_SETTINGS,
        quarantineGroupId: 99,
        lang: 'en',
        now
      })
    },
    {
      id: 13,
      groupId: 99,
      url: 'https://www.bing.com/search?q=chrome+sidepanel+focus',
      title: 'chrome sidepanel focus - Search',
      host: 'www.bing.com',
      idleMeta: computeIdleMeta({
        tab: { id: 13, groupId: 99, url: 'https://www.bing.com/search?q=chrome+sidepanel+focus', title: 'chrome sidepanel focus - Search' },
        record: { lastAccessedAt: now - 10 * 3_600_000, firstSeenAt: now - 20 * 3_600_000 },
        settings: DEFAULT_SETTINGS,
        quarantineGroupId: 99,
        lang: 'en',
        now
      })
    },
    {
      id: 14,
      groupId: 99,
      url: 'https://news.ycombinator.com/item?id=1',
      title: 'Hacker News Thread',
      host: 'news.ycombinator.com',
      idleMeta: computeIdleMeta({
        tab: { id: 14, groupId: 99, url: 'https://news.ycombinator.com/item?id=1', title: 'Hacker News Thread' },
        record: { lastAccessedAt: now - 30 * 3_600_000, firstSeenAt: now - 35 * 3_600_000 },
        settings: DEFAULT_SETTINGS,
        quarantineGroupId: 99,
        lang: 'en',
        now
      })
    }
  ];

  const enCatRes = categorizeQuarantineTabs({
    reviewTabs: mockTabs,
    tabGroups: [{ id: 99, title: '⏳ Quarantine' }],
    allTabs: mockTabs,
    domainRules: [],
    quarantineGroupId: 99,
    lang: 'en'
  });
  assert.ok(enCatRes.categories.length >= 3);
  for (const cat of enCatRes.categories) {
    assert.equal(cjkRe.test(cat.badge), false, `English category badge contains CJK: ${cat.badge}`);
    assert.equal(cjkRe.test(cat.title), false, `English category title contains CJK: ${cat.title}`);
    assert.equal(cjkRe.test(cat.subtitle), false, `English category subtitle contains CJK: ${cat.subtitle}`);
    assert.equal(cjkRe.test(cat.oldestIdleText), false, `English oldestIdleText contains CJK: ${cat.oldestIdleText}`);
  }

  const enClusters = clusterUngroupedTabs({
    tabs: mockTabs.slice(0, 2).map((t) => ({ ...t, groupId: -1 })),
    minClusterSize: 2,
    lang: 'en'
  });
  assert.equal(enClusters.length, 1);
  assert.equal(cjkRe.test(enClusters[0].categoryBadge), false);

  const enPlan = compileApprovalPlanFromToolCalls({
    toolCalls: [
      { name: 'protect_tabs_forever', args: { tabIds: [11], protect: true } },
      { name: 'close_tabs', args: { tabIds: [13] } }
    ],
    summaryText: 'Lock lab and close search',
    enrichedTabs: mockTabs,
    tabGroups: [{ id: 99, title: '⏳ Quarantine' }],
    quarantineGroupId: 99,
    lang: 'en'
  });
  assert.equal(enPlan.items.length, 2);
  for (const item of enPlan.items) {
    assert.equal(cjkRe.test(item.originLabel), false, `English originLabel contains CJK: ${item.originLabel}`);
    assert.equal(cjkRe.test(item.actionLabel), false, `English actionLabel contains CJK: ${item.actionLabel}`);
  }

  // 4. 校验审阅面板 #pane-review 焦点锚点、左手 [X / S / D] 快捷键桥接与移出后自动切下一张待清理网页策略
  const spHtml = fs.readFileSync(path.join(ROOT, 'src/sidepanel/sidepanel.html'), 'utf8');
  assert.match(spHtml, /id="pane-review"[^>]*tabindex="-1"/);
  const spJs = fs.readFileSync(path.join(ROOT, 'src/sidepanel/sidepanel.js'), 'utf8');
  assert.match(spJs, /<span class="keycap">D<\/span>/);
  assert.match(spJs, /activateNextInBrowser:\s*true/);
  const bridgeJs = fs.readFileSync(path.join(ROOT, 'src/content/review-hotkeys.js'), 'utf8');
  assert.match(bridgeJs, /KeyX/);
  assert.match(bridgeJs, /KeyS/);
  assert.match(bridgeJs, /KeyD/);
  assert.match(bridgeJs, /WEBPAGE_REVIEW_HOTKEY/);
  const swJs = fs.readFileSync(path.join(ROOT, 'src/background/service-worker.js'), 'utf8');
  assert.match(swJs, /activateNextInBrowser\s*=\s*true/);
  assert.match(swJs, /WEBPAGE_REVIEW_HOTKEY/);

  // 5. 校验设置中心页面包含跳转到 GitHub 项目主页的安全外链
  const optHtml = fs.readFileSync(path.join(ROOT, 'src/options/options.html'), 'utf8');
  assert.match(optHtml, /href="https:\/\/github\.com\/mniday\/tabpulse"/);
  assert.match(optHtml, /rel="noopener noreferrer"/);
});
