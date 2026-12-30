import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS } from '../src/shared/constants.js';
import { mergeSettings } from '../src/shared/storage.js';
import { fetchAvailableModels, callChatCompletion } from '../src/shared/ai-client.js';
import { planTabActionsWithAi } from '../src/shared/ai-agent.js';
import { MCP_TOOL_DEFINITIONS, compileApprovalPlanFromToolCalls } from '../src/shared/mcp-tools.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('需求1验证：待清理驻留方式默认保留在内存中 (keep-in-memory)，且可自由切换为写到磁盘释放内存 (discard-to-disk)', () => {
  assert.equal(DEFAULT_SETTINGS.quarantineMemoryMode, 'keep-in-memory');
  assert.equal(DEFAULT_SETTINGS.autoDiscardOnQuarantine, false);

  const defaultMerged = mergeSettings({});
  assert.equal(defaultMerged.quarantineMemoryMode, 'keep-in-memory');
  assert.equal(defaultMerged.autoDiscardOnQuarantine, false);

  const diskMerged = mergeSettings({ quarantineMemoryMode: 'discard-to-disk' });
  assert.equal(diskMerged.quarantineMemoryMode, 'discard-to-disk');
  assert.equal(diskMerged.autoDiscardOnQuarantine, true);
});

test('需求3验证：自动获取 /models 列表 + 思考强度默认 high 及参数透传与旧模型兼容回退', async () => {
  assert.equal(DEFAULT_SETTINGS.aiConfig.reasoningEffort, 'high');
  assert.equal(DEFAULT_SETTINGS.aiConfig.timeoutSeconds, 600);

  // 1. 测试 /models 自动获取并排序去重
  let requestedModelsUrl = '';
  const models = await fetchAvailableModels({
    aiConfig: {
      baseUrl: 'https://gateway.example.com/v1/',
      apiKey: 'sk-test'
    },
    fetchImpl: async (url) => {
      requestedModelsUrl = url;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'gemini-4-neon' },
            { id: 'deepseek-reasoner' },
            { id: 'gemini-4-helium' },
            { id: 'gemini-4-neon' }
          ]
        })
      };
    }
  });

  assert.equal(requestedModelsUrl, 'https://gateway.example.com/v1/models');
  assert.deepEqual(models, ['deepseek-reasoner', 'gemini-4-helium', 'gemini-4-neon']);

  // 2. 测试默认将 reasoning_effort: "high" 透传到 /chat/completions
  let capturedBody = null;
  await callChatCompletion({
    aiConfig: {
      baseUrl: 'https://gateway.example.com/v1',
      model: 'gemini-4-neon',
      apiKey: 'sk-test',
      reasoningEffort: 'high'
    },
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'OK' } }] })
      };
    }
  });
  assert.equal(capturedBody.reasoning_effort, 'high');

  // 3. 测试遇到不支持 reasoning_effort 的旧版非推理模型返回 400 unknown parameter 时自动剥离字段兼容
  let callCount = 0;
  let secondBody = null;
  await callChatCompletion({
    aiConfig: {
      baseUrl: 'https://api.example.com/v1',
      model: 'legacy-chat',
      apiKey: 'sk-test',
      reasoningEffort: 'xhigh'
    },
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: async (_url, init) => {
      callCount++;
      if (callCount === 1) {
        return {
          ok: false,
          status: 400,
          text: async () => '{"error":"unknown parameter: reasoning_effort"}'
        };
      }
      secondBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'OK' } }] })
      };
    }
  });
  assert.equal(callCount, 2);
  assert.equal(secondBody.reasoning_effort, undefined);
});

test('需求2验证：AI 跨待清理组、其他已有业务组与未分组全局提取 AWS 网页新建分组，并拦截生成可勾选人工审批单', async () => {
  const tabGroups = [
    { id: 1, title: 'n8', color: 'pink', collapsed: false },
    { id: 6, title: '火山', color: 'blue', collapsed: true },
    { id: 99, title: '⏳ 待清理 (2)', color: 'orange', collapsed: true }
  ];

  const enrichedTabs = [
    {
      id: 102,
      groupId: 99, // 在待清理组内
      title: 'AWS EC2 Spot 实例竞价指南',
      url: 'https://docs.aws.amazon.com/ec2/spot',
      host: 'docs.aws.amazon.com',
      idleMeta: { idleMs: 90_000_000, idleText: '25小时前' }
    },
    {
      id: 105,
      groupId: 99, // 在待清理组内，但不是 AWS
      title: '旧版百度搜索结果',
      url: 'https://www.baidu.com/s?wd=weather',
      host: 'www.baidu.com',
      idleMeta: { idleMs: 20_000_000, idleText: '5小时前' }
    },
    {
      id: 215,
      groupId: 6, // 在现有的 [火山] 组内，但是 AWS 相关！
      title: 'AWS CloudFront 与火山 CDN 延迟对比',
      url: 'https://console.aws.amazon.com/cloudfront/v4/home',
      host: 'console.aws.amazon.com',
      idleMeta: { idleMs: 3_600_000, idleText: '1小时前' }
    },
    {
      id: 501,
      groupId: -1, // 未分组散落页
      title: 'Amazon S3 Bucket 权限配置',
      url: 'https://s3.console.aws.amazon.com/s3/buckets',
      host: 's3.console.aws.amazon.com',
      idleMeta: { idleMs: 1_800_000, idleText: '30分钟前' }
    },
    {
      id: 502,
      groupId: -1, // 未分组跨站知乎贴，标题含 AWS
      title: '知乎：AWS 账单预算告警设置防坑教程',
      url: 'https://www.zhihu.com/question/667788',
      host: 'www.zhihu.com',
      idleMeta: { idleMs: 7_200_000, idleText: '2小时前' }
    }
  ];

  // 模拟大模型两轮 Tool Calling：
  // 第 1 轮自动调用只读工具 search_tabs (免审批直接读)；
  // 第 2 轮根据检索到的 4 个 AWS 标签调用写工具 create_or_move_to_group (被拦截生成人工审批单！)
  let llmTurn = 0;
  const mockFetch = async (_url, init) => {
    llmTurn++;
    const req = JSON.parse(init.body);
    assert.equal(req.reasoning_effort, 'high');

    if (llmTurn === 1) {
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
                    id: 'call_read_1',
                    type: 'function',
                    function: {
                      name: 'search_tabs',
                      arguments: JSON.stringify({ keywords: ['aws', 'amazonaws', 's3', 'ec2'], scope: 'all' })
                    }
                  }
                ]
              }
            }
          ]
        })
      };
    }

    // 验证第 1 轮只读工具真的免审批返回了全部 4 个跨组/待清理的 AWS 标签给模型
    const toolResultMsg = req.messages.find((m) => m.role === 'tool');
    const parsedToolOut = JSON.parse(toolResultMsg.content);
    assert.equal(parsedToolOut.matchedCount, 4);

    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: '共找到 4 个 AWS 相关网页（含待清理组 1 个、火山组 1 个、未分组 2 个），已生成新建 [AWS] 标签组并移入的审批方案。',
              tool_calls: [
                {
                  id: 'call_write_1',
                  type: 'function',
                  function: {
                    name: 'create_or_move_to_group',
                    arguments: JSON.stringify({
                      tabIds: parsedToolOut.tabs.map((t) => t.tabId),
                      targetGroupTitle: 'AWS',
                      forceCreateNewGroup: true,
                      color: 'orange'
                    })
                  }
                }
              ]
            }
          }
        ]
      })
    };
  };

  const res = await planTabActionsWithAi({
    userPrompt: '把待清理的AWS相关的网页以及全部标签页里面的不管在不在其他组只要是AWS的都新建一个组放到里面',
    aiConfig: {
      baseUrl: 'https://gateway.example.com/v1',
      model: 'gemini-4-neon',
      apiKey: 'sk-test',
      reasoningEffort: 'high'
    },
    windowContext: {
      enrichedTabs,
      tabGroups,
      quarantineGroupId: 99,
      stashItems: []
    },
    fetchImpl: mockFetch
  });

  assert.equal(res.status, 'needs_approval');
  assert.equal(res.readTrace.length, 1);
  assert.equal(res.approvalPlan.items.length, 4);
  assert.equal(res.approvalPlan.crossGroupCount, 1); // 准确标出 1 个来自现有受保护组 [火山]
  assert.equal(
    res.approvalPlan.items.find((i) => i.tabId === 102)?.originLabel,
    '原在 [⏳ 待清理]'
  );
  assert.equal(
    res.approvalPlan.items.find((i) => i.tabId === 215)?.originLabel,
    '原在 [火山] 组'
  );

  // 同时验证高危 close_tabs 动作会被标为 danger 红标
  const dangerPlan = compileApprovalPlanFromToolCalls({
    toolCalls: [{ name: 'close_tabs', args: { tabIds: [105] } }],
    enrichedTabs,
    tabGroups,
    quarantineGroupId: 99
  });
  assert.equal(dangerPlan.dangerCount, 1);
  assert.equal(dangerPlan.items[0].riskLevel, 'danger');
});

test('本地标准 stdio MCP Server 协议实测：initialize 与 tools/list 完整暴露 14 项标签管理工具', async () => {
  const serverPath = path.join(ROOT, 'mcp-server/tabpulse-mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, TABPULSE_WS_PORT: '17399' },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const responses = [];
  let stdoutBuf = '';

  const donePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('MCP stdio test timed out'));
    }, 8000);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        responses.push(JSON.parse(line));
        if (responses.length >= 2) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
  });

  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    }) + '\n'
  );
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {}
    }) + '\n'
  );

  await donePromise;
  child.stdin.end();
  child.kill();

  assert.equal(responses[0].result.serverInfo.name, 'tabpulse-mcp');
  assert.equal(responses[1].result.tools.length, MCP_TOOL_DEFINITIONS.length);
  assert.equal(responses[1].result.tools.length, 14);
  assert.equal(
    responses[1].result.tools.some((t) => t.name === 'create_or_move_to_group'),
    true
  );
  assert.equal(
    responses[1].result.tools.some((t) => t.name === 'protect_tabs_forever'),
    true
  );
  assert.equal(
    responses[1].result.tools.some((t) => t.name === 'pin_or_unpin_tabs'),
    true
  );
});

test('本地 MCP Server <-> 浏览器 WebSocket 全链路通信实测：tools/call 只读秒回与写操作人工审批往返', async () => {
  const port = 17412;
  const serverPath = path.join(ROOT, 'mcp-server/tabpulse-mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, TABPULSE_WS_PORT: String(port) },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const rpcResponses = new Map();
  let stdoutBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      if (obj.id !== undefined) rpcResponses.set(obj.id, obj);
    }
  });

  // 先发送 initialize 确保本地 WS 服务已就绪监听
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' }
    }) + '\n'
  );

  while (!rpcResponses.has(10)) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // 使用与 Edge 扩展一致的原生标准 WebSocket 接入 127.0.0.1 桥接端口
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'MCP_TOOL_CALL') {
      if (msg.toolName === 'search_tabs') {
        ws.send(
          JSON.stringify({
            requestId: msg.requestId,
            ok: true,
            result: { matchedCount: 2, tabs: [{ tabId: 102, title: 'AWS EC2' }, { tabId: 215, title: 'AWS S3' }] }
          })
        );
      } else if (msg.toolName === 'create_or_move_to_group') {
        // 模拟用户在侧边栏勾选批准后返回结果
        setTimeout(() => {
          ws.send(
            JSON.stringify({
              requestId: msg.requestId,
              ok: true,
              result: { approved: true, executedCount: 2, skippedByUserCount: 0 }
            })
          );
        }, 25);
      }
    }
  };

  // 测试外部 AI 调用只读工具 + 写操作审批工具
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'search_tabs', arguments: { keywords: ['aws'] } }
    }) + '\n'
  );
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'create_or_move_to_group',
        arguments: { tabIds: [102, 215], targetGroupTitle: 'AWS', forceCreateNewGroup: true }
      }
    }) + '\n'
  );

  while (!rpcResponses.has(11) || !rpcResponses.has(12)) {
    await new Promise((r) => setTimeout(r, 15));
  }

  const searchRes = JSON.parse(rpcResponses.get(11).result.content[0].text);
  const approveRes = JSON.parse(rpcResponses.get(12).result.content[0].text);

  assert.equal(searchRes.matchedCount, 2);
  assert.equal(approveRes.approved, true);
  assert.equal(approveRes.executedCount, 2);

  ws.close();
  child.stdin.end();
  child.kill();
});
