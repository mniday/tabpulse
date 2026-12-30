import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, splitTableCells, stripMarkdownToPlain } from '../src/shared/markdown.js';
import { DEFAULT_SETTINGS } from '../src/shared/constants.js';
import {
  mergeSettings,
  pruneOperationLedger,
  loadAppState,
  exportBackupPayload,
  importBackupPayload,
  createInitialState
} from '../src/shared/storage.js';
import { computeIdleMeta } from '../src/shared/tracker.js';
import {
  planTabActionsWithAi,
  continueAiAfterQuestion,
  revisePendingApprovalPlan
} from '../src/shared/ai-agent.js';

test('v1.3 需求1：完整 GFM Markdown 渲染（含转义竖线 \\| 表格、单行挤占表格还原、代码块、任务列表、告警块与 XSS 防护）', () => {
  // 1. 复现用户截图1/2 含转义竖线 \| 的多行 GFM 表格与代码块
  const multiLineMd = [
    '我已经全量检查所有标签页，确认与 AWS 相关的网页只有 **4 个**：',
    '',
    '| tabId | 标题 | 当前所在组 |',
    '| :--- | :--- | :---: |',
    '| 101 | SecurityGroup \\| EC2 \\| us-east-1 (控制台) | ⏳ 待清理 |',
    '| 102 |  | ⏳ 待清理 |',
    '',
    '> [!TIP] 补充说明',
    '> `ping.example.com/check/203.0.113.42:22` 不算 AWS 官方控制台。',
    '',
    '- [x] 已扫描待清理组',
    '- [ ] 等待人工确认',
    '',
    '```json',
    '{"group": "AWS", "count": 4}',
    '```'
  ].join('\n');

  const html1 = renderMarkdown(multiLineMd);
  assert.ok(html1.includes('<table class="md-table">'), '应渲染为标准 HTML 表格');
  assert.ok(
    html1.includes('<td>SecurityGroup | EC2 | us-east-1 (控制台)</td>') ||
      html1.includes('<td style="text-align:left">SecurityGroup | EC2 | us-east-1 (控制台)</td>'),
    '单元格内的 \\| 应还原为单个 | 且不被误切列'
  );
  // 验证含空单元格的第二行未被破坏（共 2 行 tr 数据）
  assert.equal((html1.match(/<tr>/g) || []).length, 3); // 1 表头 tr + 2 数据 tr
  assert.ok(html1.includes('md-alert-tip'), '应渲染 [!TIP] 提示引用块');
  assert.ok(html1.includes('type="checkbox" class="md-task-chk" disabled checked'), '应渲染 GFM 任务复选框');
  assert.ok(html1.includes('<pre class="md-pre"><code data-lang="json">'), '应渲染带语言标记的围栏代码块');

  // 2. 复现用户截图2/3 单行挤占式 GFM 表格（前后紧贴说明文字 + 行间 || + 单元格内 \|）
  const collapsedSingleLineMd =
    '找到了 4 个与 DeepSeek 相关的页面，其中**正好有一个已经被自动扔进「⏳ 待清理」组**了： | tabId | 标题 | URL | 当前归属 | |---|---|---|---| | 201 | DeepSeek | platform.deepseek.com/usage | ⏳ 待清理 | || 202 | DeepSeek \\| 深度求索 | www.deepseek.com | 未分组 |**处理思路**: 使用单页持久免清理锁保护即可。';

  const html2 = renderMarkdown(collapsedSingleLineMd);
  assert.ok(html2.includes('<table class="md-table">'), '单行挤占表格也应自动还原为标准 HTML 表格');
  assert.ok(html2.includes('<td>DeepSeek | 深度求索</td>'), '单行表格中的 \\| 同样应保持在同一单元格');
  assert.ok(html2.includes('<strong>处理思路</strong>'), '紧贴表格末尾的加粗说明应独立分段渲染');

  // 3. XSS 注入安全拦截验证
  const maliciousMd =
    '<script>alert(1)</script> [恶意点击](javascript:alert(2)) [正常链接](https://platform.deepseek.com)';
  const safeHtml = renderMarkdown(maliciousMd);
  assert.ok(!safeHtml.includes('<script>'), '必须转义原始 script 标签');
  assert.ok(!safeHtml.includes('javascript:'), '必须拦截 javascript: 伪协议链接');
  assert.ok(safeHtml.includes('href="https://platform.deepseek.com"'), '应保留合法的 https 链接');

  // 4. 单行纯文本摘要剥离（用于撤销账本标题）
  const plain = stripMarkdownToPlain('已生成 **3 项** 操作：| a | b | |---|---| | 1 | 2 | `protect_tabs_forever`');
  assert.ok(!plain.includes('**') && !plain.includes('|---|') && !plain.includes('`'));
});

test('v1.3 需求2：📌 原地单页持久化免清理锁（不新建组跨重启免进待清理）与可配置默认 7 天撤销账本', async () => {
  // 1. 默认保留上限为 7 天，且可在设置中自定义
  assert.equal(DEFAULT_SETTINGS.undoRetentionDays, 7);
  const customSettings = mergeSettings({ undoRetentionDays: 14 });
  assert.equal(customSettings.undoRetentionDays, 14);

  // 2. 验证 📌 protectedUrls 单页保护：即使未分组且闲置 120 小时，也绝不标记为 shouldQuarantine
  const now = 1_800_000_000_000;
  const tab = {
    id: 1717,
    groupId: -1, // 普通未分组标签，不占任何标签组位
    url: 'https://platform.deepseek.com/usage?utm_source=test',
    title: 'DeepSeek 用量看板',
    active: false,
    pinned: false,
    audible: false
  };
  const record = {
    lastAccessedAt: now - 120 * 3_600_000, // 闲置 5 天 (120h >> 24h)
    firstSeenAt: now - 150 * 3_600_000,
    url: tab.url
  };

  // 未加锁前：超期应进入待清理
  const metaBefore = computeIdleMeta({
    tab,
    record,
    settings: DEFAULT_SETTINGS,
    protectedUrls: {},
    now
  });
  assert.equal(metaBefore.isOverdue, true);
  assert.equal(metaBefore.isUrlProtected, false);
  assert.equal(metaBefore.shouldQuarantine, true);

  // 加上 📌 单页持久免清理锁后（按去追踪参数后的规范化 URL 匹配）：永久豁免待清理，且无需建组！
  const protectedUrls = {
    'https://platform.deepseek.com/usage': {
      url: 'https://platform.deepseek.com/usage',
      title: 'DeepSeek 用量看板',
      addedAt: now
    }
  };
  const metaProtected = computeIdleMeta({
    tab,
    record,
    settings: DEFAULT_SETTINGS,
    protectedUrls,
    now
  });
  assert.equal(metaProtected.isUrlProtected, true);
  assert.equal(metaProtected.shouldQuarantine, false);

  // 3. 验证 7 天多步操作撤销账本过期裁剪与旧快照平滑迁移
  const entries = [
    { opId: 'op_recent_1', timestamp: now - 1 * 86_400_000, category: 'ai', actionTitle: '1天前 AI 操作' },
    { opId: 'op_recent_6', timestamp: now - 6.5 * 86_400_000, category: 'manual', actionTitle: '6.5天前手动关闭' },
    { opId: 'op_expired_8', timestamp: now - 8 * 86_400_000, category: 'ai', actionTitle: '8天前超期记录' }
  ];
  const pruned7d = pruneOperationLedger(entries, 7, 300, now);
  assert.deepEqual(
    pruned7d.map((e) => e.opId),
    ['op_recent_1', 'op_recent_6']
  );

  // 若用户在设置中改为保留 15 天，则 8 天前的操作仍可保留并撤销
  const pruned15d = pruneOperationLedger(entries, 15, 300, now);
  assert.equal(pruned15d.length, 3);

  // 验证旧版单步 lastAiUndoSnapshot 自动升级迁移入 operationLedger
  const fakeArea = {
    async get() {
      return {
        tabpulse_state_v1: {
          settings: { undoRetentionDays: 7 },
          lastAiUndoSnapshot: {
            createdAt: Date.now() - 3600_000,
            summary: '旧版 AI 归组快照'
          }
        }
      };
    }
  };
  const migratedState = await loadAppState(fakeArea);
  assert.equal(migratedState.operationLedger.length, 1);
  assert.equal(migratedState.operationLedger[0].actionTitle, '旧版 AI 归组快照');

  // 验证备份导入导出完整保留 protectedUrls
  const initState = createInitialState();
  initState.protectedUrls = protectedUrls;
  const exportedJson = exportBackupPayload(initState);
  const importedState = importBackupPayload(exportedJson, createInitialState());
  assert.ok(importedState.protectedUrls['https://platform.deepseek.com/usage']);
});

test('v1.3 需求3：类 Antigravity 交互式提问卡片（选项+手动输入）与待审批卡片原地对话修改方案（解决图3 DeepSeek 场景）', async () => {
  const tabGroups = [{ id: 99, title: '⏳ 待清理 (1)', color: 'orange', collapsed: true }];
  const enrichedTabs = [
    {
      id: 1717,
      groupId: 99,
      title: 'DeepSeek Usage',
      url: 'https://platform.deepseek.com/usage',
      host: 'platform.deepseek.com',
      idleMeta: { idleMs: 122_400_000, idleText: '1天10小时', isUrlProtected: false }
    },
    {
      id: 1865,
      groupId: -1,
      title: 'DeepSeek | 深度求索',
      url: 'https://www.deepseek.com/',
      host: 'www.deepseek.com',
      idleMeta: { idleMs: 360_000, idleText: '6分钟前', isUrlProtected: false }
    },
    {
      id: 1868,
      groupId: -1,
      title: 'DeepSeek 开放平台 API Keys',
      url: 'https://platform.deepseek.com/api_keys',
      host: 'platform.deepseek.com',
      idleMeta: { idleMs: 360_000, idleText: '6分钟前', isUrlProtected: false }
    }
  ];

  const aiConfig = {
    baseUrl: 'https://gateway.example.com/v1',
    model: 'deepseek-flash',
    apiKey: 'sk-test',
    reasoningEffort: 'high'
  };
  const windowContext = {
    enrichedTabs,
    tabGroups,
    quarantineGroupId: 99,
    stashItems: []
  };

  // --- 阶段 A：指令有歧义（4 个页面指代不明 + 其余去留未定），AI 先调 search_tabs 再调 ask_user_question ---
  let stepATurn = 0;
  const askRes = await planTabActionsWithAi({
    userPrompt: '帮我设置一下不要把 DeepSeek 的这个网页关闭，到时间了也不要给我放到待清理里面',
    aiConfig,
    windowContext,
    fetchImpl: async () => {
      stepATurn++;
      if (stepATurn === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_ds_search',
                      type: 'function',
                      function: {
                        name: 'search_tabs',
                        arguments: JSON.stringify({ keywords: ['deepseek'], scope: 'all' })
                      }
                    }
                  ]
                }
              }
            ]
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: '',
                tool_calls: [
                  {
                    id: 'call_ds_ask',
                    type: 'function',
                    function: {
                      name: 'ask_user_question',
                      arguments: JSON.stringify({
                        contextSummary: '当前共有 **3 个** DeepSeek 页面，请确认你要持久化保护哪一个，以及其余页面的处理方式：',
                        questions: [
                          {
                            id: 'q_target',
                            question: '你要持久化保留哪一个 DeepSeek 页面？',
                            multiSelect: false,
                            options: [
                              '(推荐) DeepSeek Usage (platform.deepseek.com/usage，当前在待清理组)',
                              'DeepSeek | 深度求索 (www.deepseek.com)',
                              'DeepSeek 开放平台 API Keys'
                            ]
                          },
                          {
                            id: 'q_protect_mode',
                            question: '希望用哪种方式保留它，其余 2 个 DeepSeek 页面怎么处理？',
                            multiSelect: false,
                            options: [
                              '(推荐) 📌 原地单页持久免清理（不新建标签组），其余 2 个直接关闭',
                              '📌 原地单页持久免清理，其余 2 个保持原样不动',
                              '新建 [DeepSeek] 标签组把全部放进去'
                            ]
                          }
                        ]
                      })
                    }
                  }
                ]
              }
            }
          ]
        })
      };
    }
  });

  assert.equal(askRes.status, 'needs_clarification');
  assert.ok(askRes.questionCard);
  assert.equal(askRes.questionCard.questions.length, 2);

  // --- 阶段 B：用户在提问卡片中点选选项 + 填写自定义补充后，无缝续接生成「单页免清理 + 关闭其余」方案 ---
  let capturedContinuationMessages = null;
  const afterAnswerRes = await continueAiAfterQuestion({
    questionCard: askRes.questionCard,
    answersPayload: {
      answers: [
        {
          question: '你要持久化保留哪一个 DeepSeek 页面？',
          selectedOptions: ['(推荐) DeepSeek Usage (platform.deepseek.com/usage，当前在待清理组)'],
          customText: ''
        },
        {
          question: '希望用哪种方式保留它，其余 2 个 DeepSeek 页面怎么处理？',
          selectedOptions: ['(推荐) 📌 原地单页持久免清理（不新建标签组），其余 2 个直接关闭'],
          customText: '不要新建任何组，就留这一个就行'
        }
      ],
      extraNote: ''
    },
    aiConfig,
    windowContext,
    fetchImpl: async (_url, init) => {
      capturedContinuationMessages = JSON.parse(init.body).messages;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: '已按你的选择：将 `platform.deepseek.com/usage` 移出待清理并开启 **📌 原地单页持久免清理锁**（不新建分组），同时关闭其余 2 个 DeepSeek 页面。',
                tool_calls: [
                  {
                    id: 'call_protect_1',
                    type: 'function',
                    function: {
                      name: 'protect_tabs_forever',
                      arguments: JSON.stringify({ tabIds: [1717], protect: true })
                    }
                  },
                  {
                    id: 'call_close_others',
                    type: 'function',
                    function: {
                      name: 'close_tabs',
                      arguments: JSON.stringify({ tabIds: [1865, 1868], reason: '用户确认仅保留用量页，其余直接关闭' })
                    }
                  }
                ]
              }
            }
          ]
        })
      };
    }
  });

  // 验证回答已作为对应 tool_call_id 的 tool 消息无缝拼入原会话
  const toolReply = capturedContinuationMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_ds_ask');
  assert.ok(toolReply && toolReply.content.includes('不要新建任何组'));

  assert.equal(afterAnswerRes.status, 'needs_approval');
  assert.equal(afterAnswerRes.approvalPlan.items.length, 3);
  assert.equal(afterAnswerRes.approvalPlan.items[0].opType, 'protect_tabs_forever');
  assert.equal(afterAnswerRes.approvalPlan.items[0].tabId, 1717);
  assert.equal(afterAnswerRes.approvalPlan.dangerCount, 2); // 其余两个关闭操作标红待确认

  // --- 阶段 C：若 AI 已经生成了一版“新建 DeepSeek 组”的待审批卡片（如图3），用户在卡片内直接输入修改意见就地改方案 ---
  const wrongGroupPlanRes = await planTabActionsWithAi({
    userPrompt: '保护 DeepSeek 网页',
    aiConfig,
    windowContext,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: '准备新建 [DeepSeek] 组放入这 3 个页面。',
              tool_calls: [
                {
                  id: 'call_wrong_grp',
                  type: 'function',
                  function: {
                    name: 'create_or_move_to_group',
                    arguments: JSON.stringify({
                      tabIds: [1717, 1865, 1868],
                      targetGroupTitle: 'DeepSeek',
                      forceCreateNewGroup: true
                    })
                  }
                }
              ]
            }
          }
        ]
      })
    })
  });
  assert.equal(wrongGroupPlanRes.approvalPlan.items[0].opType, 'create_or_move_to_group');

  let capturedReviseMessages = null;
  const revisedRes = await revisePendingApprovalPlan({
    existingPlan: wrongGroupPlanRes.approvalPlan,
    revisionPrompt: '不要新建一个组，我只要把 usage 那一个标签页持久化保存着，其他两个直接删掉',
    aiConfig,
    windowContext,
    fetchImpl: async (_url, init) => {
      capturedReviseMessages = JSON.parse(init.body).messages;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: '已按修改意见调整方案：不再新建分组，仅对 `usage` 开启 **📌 持久免清理保护**，其余 2 个页面直接关闭。',
                tool_calls: [
                  {
                    id: 'call_rev_protect',
                    type: 'function',
                    function: {
                      name: 'protect_tabs_forever',
                      arguments: JSON.stringify({ tabIds: [1717], protect: true })
                    }
                  },
                  {
                    id: 'call_rev_close',
                    type: 'function',
                    function: {
                      name: 'close_tabs',
                      arguments: JSON.stringify({ tabIds: [1865, 1868] })
                    }
                  }
                ]
              }
            }
          ]
        })
      };
    }
  });

  // 验证未执行的 tool_call 已补齐合法的 pending_revision tool 响应，不会触发 OpenAI 400 tool_call_id 协议报错
  const closedPendingToolMsg = capturedReviseMessages.find(
    (m) => m.role === 'tool' && m.tool_call_id === 'call_wrong_grp'
  );
  assert.ok(closedPendingToolMsg && closedPendingToolMsg.content.includes('pending_revision'));

  assert.equal(revisedRes.status, 'needs_approval');
  assert.equal(revisedRes.approvalPlan.items.length, 3);
  assert.equal(
    revisedRes.approvalPlan.items.some((i) => i.opType === 'create_or_move_to_group'),
    false,
    '修订后不应再包含任何新建分组动作'
  );
  assert.equal(revisedRes.approvalPlan.items[0].opType, 'protect_tabs_forever');
  assert.equal(revisedRes.approvalPlan.dangerCount, 2);
});
