/**
 * TabPulse 标签管家 - 统一 MCP / OpenAI Tool-Calling 标签操控工具集与审批单编译器 (v1.3)
 * 新增：
 * 1) protect_tabs_forever: 📌 原地单页持久化免清理锁（不新建标签组、自动移出待清理组、重启浏览器也永久不进待清理）
 * 2) pin_or_unpin_tabs: 浏览器原生固定标签页到最左侧小图标 (Pin / Unpin)
 * 3) ask_user_question: 类 Antigravity 结构化提问工具（单选/多选推荐项 + 前端自动附带自由手动输入框）
 */
import { getParsedUrlBundle } from './url-utils.js';

export const READ_ONLY_TOOL_NAMES = new Set([
  'list_all_tabs',
  'search_tabs',
  'list_tab_groups',
  'list_stash_items'
]);

export function isReadOnlyTool(toolName) {
  return READ_ONLY_TOOL_NAMES.has(toolName);
}

/**
 * 面向内置 AI 的交互式追问工具（遇到指代不明或多种合理方案时主动提问用户）
 */
export const ASK_USER_QUESTION_TOOL = {
  name: 'ask_user_question',
  description:
    '【交互追问·免猜脑补】当用户的指令存在指代不明或有多种处理路径时（例如：匹配到多个同网站标签不确定只保留哪一个、不确定其余几个页面是直接关闭还是保留不动、不确定“不要放进待清理/持久化保留”是用📌原地单页持久免清理锁、固定最左侧小图标还是新建标签组），请调用此工具向用户弹出 1~3 个选择题。每个选项列表将最推荐的一项放第 1 个并以“(推荐) ”开头，界面会自动为每题提供自由手动输入框。用户意图完全明确无歧义时无需调用。',
  inputSchema: {
    type: 'object',
    properties: {
      contextSummary: {
        type: 'string',
        description: '简短向用户汇报你查到了哪些相关标签页（支持完整 Markdown，如列表或简短表格）'
      },
      questions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '问题唯一短标识，如 q1, q2' },
            question: { type: 'string', description: '清晰简明的问题描述' },
            multiSelect: {
              type: 'boolean',
              description: '是否允许用户勾选多个选项（例如从 4 个网页中勾选要保留的页面时设为 true）'
            },
            options: {
              type: 'array',
              items: { type: 'string' },
              description: '2~5 个候选答案（推荐项放第 1 个并以“(推荐) ”开头；不要手写“其他”，前端自带手动输入框）'
            }
          },
          required: ['question', 'options']
        }
      }
    },
    required: ['questions']
  }
};

/**
 * 标准 MCP Tool Schema (14 项浏览器标签查询与操控工具，内外双通)
 */
export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'list_all_tabs',
    description:
      '【只读·免审批】列出当前浏览器窗口内的标签页详情（包含标签ID、完整标题、URL、域名、所属分组名、是否在待清理组、是否已加📌持久免清理锁、闲置小时数、是否休眠等）。默认返回全部标签（含所有已有分组、待清理组与未分组散落页）。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['all', 'ungrouped', 'quarantine', 'grouped'],
          description: '筛选范围：all(全部标签)、ungrouped(仅未分组)、quarantine(仅待清理组)、grouped(仅已有业务组)'
        },
        groupTitle: {
          type: 'string',
          description: '可选：按现有分组名称精确或模糊筛选'
        },
        minIdleHours: {
          type: 'number',
          description: '可选：仅返回闲置超过指定小时数的标签'
        },
        includePinned: {
          type: 'boolean',
          description: '是否包含固定标签页，默认 true'
        }
      }
    }
  },
  {
    name: 'search_tabs',
    description:
      '【只读·免审批】按一个或多个关键词在全部标签页（含待清理组、其他所有已有分组及未分组页面）中搜索匹配的网页，同时匹配标题、URL、域名与分组名。',
    inputSchema: {
      type: 'object',
      properties: {
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '搜索关键词数组（命中任一关键词即返回，例如搜 AWS 可传 ["aws", "amazonaws", "ec2", "s3"]）'
        },
        scope: {
          type: 'string',
          enum: ['all', 'ungrouped', 'quarantine', 'grouped'],
          description: '搜索范围，默认 all（跨所有分组与待清理全局搜索）'
        }
      },
      required: ['keywords']
    }
  },
  {
    name: 'list_tab_groups',
    description:
      '【只读·免审批】列出当前窗口中所有的原生标签组（包括用户现有的业务组与待清理组），返回 groupId、组名、颜色、折叠状态与标签数量。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'list_stash_items',
    description:
      '【只读·免审批】查询“稍后再看暂存箱”中已保存的网页条目。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '可选搜索词，按标题/域名/标签过滤暂存记录'
        },
        limit: {
          type: 'number',
          description: '返回最大条数，默认 30'
        }
      }
    }
  },
  {
    name: 'protect_tabs_forever',
    description:
      '【写操作·需人工审批】将指定标签页设为「📌 原地单页持久化免清理锁」（或取消保护）。开启保护后：保持普通标签外观、不需要新建标签组也不占分组栏位；若当前在待清理组内会自动移出为普通标签；且跨浏览器重启也永久不会因闲置超期被放进待清理组！适合保护单个或少数几个常驻页面。',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: '要开启或解除持久免清理锁的标签页 ID 列表'
        },
        protect: {
          type: 'boolean',
          description: 'true 为开启📌持久免清理保护（默认），false 为解除保护'
        },
        reason: { type: 'string' }
      },
      required: ['tabIds']
    }
  },
  {
    name: 'pin_or_unpin_tabs',
    description:
      '【写操作·需人工审批】调用浏览器原生固定标签页能力，将指定标签页固定到标签栏最左侧缩成小图标 (Pin)，或取消固定 (Unpin)。',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: '要固定或取消固定的标签页 ID 列表'
        },
        pinned: {
          type: 'boolean',
          description: 'true 为固定到最左侧小图标（默认），false 为取消固定'
        },
        reason: { type: 'string' }
      },
      required: ['tabIds']
    }
  },
  {
    name: 'create_or_move_to_group',
    description:
      '【写操作·需人工审批】将指定的多个标签页（无论原本在待清理组、在其他已有分组内、还是未分组）归入新建的标签组或现有的标签组。注意：如果用户只是想保护 1 个网页不进待清理而非想建组，优先用 protect_tabs_forever 而不要专门为 1 个网页新建分组。',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: '要归组的标签页 ID 列表'
        },
        targetGroupTitle: {
          type: 'string',
          description: '目标标签组名称（如 "AWS"）'
        },
        forceCreateNewGroup: {
          type: 'boolean',
          description: '是否强制新建一个独立标签组（当用户明确要求“新建一个组”时设为 true）'
        },
        targetGroupId: {
          type: 'number',
          description: '可选：若明确移入某个已知 groupId 的现有组可直传'
        },
        color: {
          type: 'string',
          enum: ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'],
          description: '新分组颜色，默认 orange 或 blue'
        },
        collapsed: {
          type: 'boolean',
          description: '归组后是否折叠该组，默认 false'
        },
        reason: { type: 'string' }
      },
      required: ['tabIds', 'targetGroupTitle']
    }
  },
  {
    name: 'ungroup_tabs',
    description:
      '【写操作·需人工审批】将指定的标签页从所在分组（或待清理组）中移出，恢复为普通未分组散落标签。',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: '要移出分组的标签 ID 列表'
        },
        reason: { type: 'string' }
      },
      required: ['tabIds']
    }
  },
  {
    name: 'update_tab_group',
    description:
      '【写操作·需人工审批】修改现有标签组的名称、颜色或折叠/展开状态。',
    inputSchema: {
      type: 'object',
      properties: {
        groupId: {
          type: 'number',
          description: '要修改的原生标签组 groupId'
        },
        newTitle: { type: 'string', description: '新组名（可选）' },
        color: {
          type: 'string',
          enum: ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']
        },
        collapsed: { type: 'boolean', description: '是否折叠（可选）' },
        reason: { type: 'string' }
      },
      required: ['groupId']
    }
  },
  {
    name: 'close_tabs',
    description:
      '【高危写操作·需人工审批·支持7天撤销】关闭指定的标签页。会在人工审批单中醒目标红，只有用户确认批准后才会真正关闭，并自动记入多步撤销历史。',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: '准备关闭的标签页 ID 列表'
        },
        reason: {
          type: 'string',
          description: '关闭原因说明'
        }
      },
      required: ['tabIds']
    }
  },
  {
    name: 'stash_tabs',
    description:
      '【写操作·需人工审批】将指定标签页保存到“稍后再看暂存箱”并关闭原标签页，释放顶部标签栏且不丢失网页链接。',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: '要暂存的标签页 ID 列表'
        },
        tag: {
          type: 'string',
          description: '可选分类标签名'
        },
        closeAfterStash: {
          type: 'boolean',
          description: '暂存后是否关闭原标签页，默认 true'
        },
        reason: { type: 'string' }
      },
      required: ['tabIds']
    }
  },
  {
    name: 'set_tabs_memory_state',
    description:
      '【写操作·需人工审批】控制指定标签页的内存驻留状态：释放物理内存并写入磁盘缓存休眠 (discard-to-disk)，或唤醒重新加载回内存 (reload-to-memory)。',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: '目标标签页 ID 列表'
        },
        mode: {
          type: 'string',
          enum: ['discard-to-disk', 'reload-to-memory'],
          description: 'discard-to-disk(释放内存写磁盘休眠) 或 reload-to-memory(重新加载进内存)'
        },
        reason: { type: 'string' }
      },
      required: ['tabIds', 'mode']
    }
  },
  {
    name: 'move_to_quarantine',
    description:
      '【写操作·需人工审批】将指定标签页移入“⏳ 待清理”组，并按用户设定的待清理内存策略处理。',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: '要移入待清理组的标签页 ID 列表'
        },
        reason: { type: 'string' }
      },
      required: ['tabIds']
    }
  },
  {
    name: 'open_or_restore_tabs',
    description:
      '【写操作·需人工审批】批量打开新的 URL 或从暂存箱恢复指定条目，可选直接归入指定名称的标签组。',
    inputSchema: {
      type: 'object',
      properties: {
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: '要新打开的网页 URL 列表'
        },
        stashIds: {
          type: 'array',
          items: { type: 'string' },
          description: '要从暂存箱恢复的条目 ID 列表'
        },
        targetGroupTitle: {
          type: 'string',
          description: '可选：打开后直接放入该名称的标签组'
        },
        color: {
          type: 'string',
          enum: ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']
        },
        reason: { type: 'string' }
      }
    }
  }
];

export function toOpenAiTools({ includeAskUser = false } = {}) {
  const defs = includeAskUser
    ? [...MCP_TOOL_DEFINITIONS, ASK_USER_QUESTION_TOOL]
    : MCP_TOOL_DEFINITIONS;
  return defs.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema
    }
  }));
}

/**
 * 执行只读工具查询（纯内存快照计算，<1ms 返回，无需人工审批）
 */
export function executeReadOnlyToolLocally(toolName, args = {}, context) {
  const {
    enrichedTabs = [],
    tabGroups = [],
    quarantineGroupId = -1,
    stashItems = []
  } = context;

  const groupMap = new Map(tabGroups.map((g) => [g.id, g]));

  const formatTabForAi = (t) => {
    const grp = t.groupId > -1 ? groupMap.get(t.groupId) : null;
    const isInQuarantine = quarantineGroupId > -1 && t.groupId === quarantineGroupId;
    return {
      tabId: t.id,
      title: t.title,
      url: t.url,
      host: t.host,
      groupId: t.groupId,
      groupTitle: isInQuarantine ? '⏳ 待清理' : (grp?.title || null),
      groupColor: grp?.color || null,
      isInQuarantine,
      isProtectedGroup: t.groupId > -1 && !isInQuarantine,
      isPersistentProtected: Boolean(t.idleMeta?.isUrlProtected),
      idleHours: +((t.idleMeta?.idleMs || 0) / 3_600_000).toFixed(2),
      idleText: t.idleMeta?.idleText || '',
      active: t.active,
      pinned: t.pinned,
      audible: t.audible,
      discarded: t.discarded
    };
  };

  if (toolName === 'list_all_tabs') {
    const scope = args.scope || 'all';
    const includePinned = args.includePinned !== false;
    const groupFilter = args.groupTitle ? String(args.groupTitle).trim().toLowerCase() : '';
    const minIdleHours = Number(args.minIdleHours) || 0;

    const filtered = enrichedTabs.filter((t) => {
      if (!includePinned && t.pinned) return false;
      const isInQ = quarantineGroupId > -1 && t.groupId === quarantineGroupId;
      const isGroupedOther = t.groupId > -1 && !isInQ;

      if (scope === 'ungrouped' && t.groupId !== -1) return false;
      if (scope === 'quarantine' && !isInQ) return false;
      if (scope === 'grouped' && !isGroupedOther) return false;

      if (groupFilter) {
        const gTitle = (groupMap.get(t.groupId)?.title || '').toLowerCase();
        if (!gTitle.includes(groupFilter)) return false;
      }

      if (minIdleHours > 0) {
        const hrs = (t.idleMeta?.idleMs || 0) / 3_600_000;
        if (hrs < minIdleHours) return false;
      }
      return true;
    });

    return {
      totalCount: filtered.length,
      tabs: filtered.map(formatTabForAi)
    };
  }

  if (toolName === 'search_tabs') {
    const rawKeywords = Array.isArray(args.keywords)
      ? args.keywords
      : args.query
        ? String(args.query).split(/\s+/)
        : [];
    const needles = rawKeywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean);
    const scope = args.scope || 'all';

    const matched = enrichedTabs.filter((t) => {
      const isInQ = quarantineGroupId > -1 && t.groupId === quarantineGroupId;
      const isGroupedOther = t.groupId > -1 && !isInQ;
      if (scope === 'ungrouped' && t.groupId !== -1) return false;
      if (scope === 'quarantine' && !isInQ) return false;
      if (scope === 'grouped' && !isGroupedOther) return false;

      if (needles.length === 0) return true;
      const gTitle = (groupMap.get(t.groupId)?.title || '').toLowerCase();
      const hay = `${t.title || ''}\n${t.url || ''}\n${t.host || ''}\n${gTitle}`.toLowerCase();
      return needles.some((kw) => hay.includes(kw));
    });

    return {
      matchedCount: matched.length,
      keywordsUsed: needles,
      tabs: matched.map(formatTabForAi)
    };
  }

  if (toolName === 'list_tab_groups') {
    const groups = tabGroups.map((g) => {
      const members = enrichedTabs.filter((t) => t.groupId === g.id);
      const hosts = [...new Set(members.map((m) => m.host).filter(Boolean))].slice(0, 5);
      return {
        groupId: g.id,
        title: g.title || '未命名组',
        color: g.color || 'grey',
        collapsed: Boolean(g.collapsed),
        isQuarantineGroup: g.id === quarantineGroupId,
        tabCount: members.length,
        sampleHosts: hosts
      };
    });
    return { groupCount: groups.length, groups };
  }

  if (toolName === 'list_stash_items') {
    const q = String(args.query || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 30));
    const list = stashItems
      .filter(
        (s) =>
          !q ||
          String(s.title || '').toLowerCase().includes(q) ||
          String(s.domain || '').toLowerCase().includes(q) ||
          String(s.url || '').toLowerCase().includes(q) ||
          (s.tags || []).some((tg) => tg.toLowerCase().includes(q))
      )
      .slice(0, limit);
    return { totalMatched: list.length, items: list };
  }

  throw new Error(`未知只读工具: ${toolName}`);
}

/**
 * 将 AI 或外部 MCP 提交的写工具调用编译为结构化「可视化可勾选人工审批单」
 */
export function compileApprovalPlanFromToolCalls({
  toolCalls = [],
  summaryText = '',
  userPrompt = '',
  source = 'builtin-ai',
  sessionMessages = null,
  rawWriteToolCalls = null,
  enrichedTabs = [],
  tabGroups = [],
  stashItems = [],
  quarantineGroupId = -1,
  lang = 'zh-CN'
}) {
  const isEn = lang === 'en';
  const tabById = new Map(enrichedTabs.map((t) => [t.id, t]));
  const groupById = new Map(tabGroups.map((g) => [g.id, g]));
  const stashById = new Map((stashItems || []).map((s) => [s.id, s]));

  const describeTabOrigin = (tab) => {
    if (!tab) return { originLabel: isEn ? 'Unknown' : '未知来源', isFromProtectedGroup: false, isFromQuarantine: false };
    if (quarantineGroupId > -1 && tab.groupId === quarantineGroupId) {
      return {
        originLabel: isEn ? 'In [⏳ Quarantine]' : '原在 [⏳ 待清理]',
        isFromProtectedGroup: false,
        isFromQuarantine: true
      };
    }
    if (tab.groupId > -1) {
      const grp = groupById.get(tab.groupId);
      const gt = grp?.title || (isEn ? 'Group' : '已有组');
      return {
        originLabel: isEn ? `In [${gt}]` : `原在 [${gt}] 组`,
        isFromProtectedGroup: true,
        isFromQuarantine: false
      };
    }
    if (tab.idleMeta?.isUrlProtected) {
      return {
        originLabel: isEn ? 'Ungrouped (📌 Locked)' : '原未分组 (📌已保护)',
        isFromProtectedGroup: false,
        isFromQuarantine: false
      };
    }
    return {
      originLabel: isEn ? 'Ungrouped' : '原未分组',
      isFromProtectedGroup: false,
      isFromQuarantine: false
    };
  };

  const items = [];
  let itemSeq = 1;
  let groupBatchSeq = 1;

  for (const call of toolCalls) {
    const name = call.name;
    const args = call.args || {};

    if (name === 'protect_tabs_forever') {
      const ids = [...new Set((args.tabIds || []).map(Number))].filter((id) => tabById.has(id));
      const protect = args.protect !== false;
      for (const tabId of ids) {
        const tab = tabById.get(tabId);
        const orig = describeTabOrigin(tab);
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'protect_tabs_forever',
          riskLevel: 'normal',
          tabId,
          title: tab.title,
          url: tab.url,
          host: tab.host,
          favIconUrl: tab.favIconUrl,
          originLabel: orig.originLabel,
          actionLabel: protect
            ? (isEn
                ? (orig.isFromQuarantine ? '📌 Leave Quarantine & Lock Forever' : '📌 Lock Forever (No Group)')
                : (orig.isFromQuarantine ? '📌 移出待清理并设为持久免清理（不建组）' : '📌 设为持久免清理（不建组）'))
            : (isEn ? 'Remove 📌 Lock' : '解除📌持久免清理保护'),
          reason: args.reason || '',
          payload: { tabId, protect }
        });
      }
    } else if (name === 'pin_or_unpin_tabs') {
      const ids = [...new Set((args.tabIds || []).map(Number))].filter((id) => tabById.has(id));
      const pinned = args.pinned !== false;
      for (const tabId of ids) {
        const tab = tabById.get(tabId);
        const orig = describeTabOrigin(tab);
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'pin_or_unpin_tabs',
          riskLevel: 'normal',
          tabId,
          title: tab.title,
          url: tab.url,
          host: tab.host,
          favIconUrl: tab.favIconUrl,
          originLabel: orig.originLabel,
          actionLabel: pinned
            ? (isEn ? '📍 Pin Tab to Left' : '📍 固定到最左侧小图标 (Pin)')
            : (isEn ? 'Unpin Tab' : '取消固定标签页'),
          reason: args.reason || '',
          payload: { tabId, pinned }
        });
      }
    } else if (name === 'create_or_move_to_group') {
      const ids = [...new Set((args.tabIds || []).map(Number))].filter((id) => tabById.has(id));
      if (ids.length === 0) continue;

      const title = String(args.targetGroupTitle || 'AI 新分组').trim();
      const forceNew = Boolean(args.forceCreateNewGroup);
      let matchedExisting = null;
      if (typeof args.targetGroupId === 'number' && groupById.has(args.targetGroupId)) {
        matchedExisting = groupById.get(args.targetGroupId);
      } else if (!forceNew) {
        matchedExisting =
          tabGroups.find(
            (g) => g.id !== quarantineGroupId && (g.title || '').trim().toLowerCase() === title.toLowerCase()
          ) || null;
      }

      const batchKey = `grp_batch_${groupBatchSeq++}`;
      const actionVerb = matchedExisting
        ? (isEn ? `📁 Move to [${matchedExisting.title}]` : `📁 移入现有组 [${matchedExisting.title}]`)
        : (isEn ? `📁 New Group [${title}]` : `📁 新建并移入 [${title}] 组`);

      for (const tabId of ids) {
        const tab = tabById.get(tabId);
        const orig = describeTabOrigin(tab);
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'create_or_move_to_group',
          riskLevel: orig.isFromProtectedGroup ? 'cross-group' : 'normal',
          tabId,
          title: tab.title,
          url: tab.url,
          host: tab.host,
          favIconUrl: tab.favIconUrl,
          originLabel: orig.originLabel,
          actionLabel: actionVerb,
          reason: args.reason || '',
          payload: {
            batchKey,
            tabId,
            targetGroupTitle: title,
            targetGroupId: matchedExisting?.id ?? null,
            forceCreateNewGroup: forceNew,
            color: args.color || 'orange',
            collapsed: Boolean(args.collapsed)
          }
        });
      }
    } else if (name === 'ungroup_tabs') {
      const ids = [...new Set((args.tabIds || []).map(Number))].filter((id) => tabById.has(id));
      for (const tabId of ids) {
        const tab = tabById.get(tabId);
        const orig = describeTabOrigin(tab);
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'ungroup_tabs',
          riskLevel: orig.isFromProtectedGroup ? 'cross-group' : 'normal',
          tabId,
          title: tab.title,
          url: tab.url,
          host: tab.host,
          favIconUrl: tab.favIconUrl,
          originLabel: orig.originLabel,
          actionLabel: isEn ? '📤 Ungroup Tab' : '📤 移出分组变为散落页',
          reason: args.reason || '',
          payload: { tabId }
        });
      }
    } else if (name === 'update_tab_group') {
      const grp = groupById.get(Number(args.groupId));
      if (!grp) continue;
      const changes = [];
      if (args.newTitle) changes.push(`改名为 [${args.newTitle}]`);
      if (args.color) changes.push(`颜色→${args.color}`);
      if (typeof args.collapsed === 'boolean') changes.push(args.collapsed ? '折叠' : '展开');
      items.push({
        itemId: `item_${itemSeq++}`,
        checked: true,
        opType: 'update_tab_group',
        riskLevel: 'normal',
        tabId: null,
        title: `标签组 [${grp.title || '未命名'}]`,
        url: '',
        host: '标签组属性变更',
        favIconUrl: '',
        originLabel: `现有组 #${grp.id}`,
        actionLabel: `🏷 ${changes.join(' · ') || '更新分组'}`,
        reason: args.reason || '',
        payload: {
          groupId: grp.id,
          newTitle: args.newTitle,
          color: args.color,
          collapsed: args.collapsed
        }
      });
    } else if (name === 'close_tabs') {
      const ids = [...new Set((args.tabIds || []).map(Number))].filter((id) => tabById.has(id));
      for (const tabId of ids) {
        const tab = tabById.get(tabId);
        const orig = describeTabOrigin(tab);
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'close_tabs',
          riskLevel: 'danger',
          tabId,
          title: tab.title,
          url: tab.url,
          host: tab.host,
          favIconUrl: tab.favIconUrl,
          originLabel: orig.originLabel,
          actionLabel: isEn ? '🔴 Close Tab' : '🔴 关闭标签页',
          reason: args.reason || '',
          payload: { tabId }
        });
      }
    } else if (name === 'stash_tabs') {
      const ids = [...new Set((args.tabIds || []).map(Number))].filter((id) => tabById.has(id));
      const closeAfter = args.closeAfterStash !== false;
      for (const tabId of ids) {
        const tab = tabById.get(tabId);
        const orig = describeTabOrigin(tab);
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'stash_tabs',
          riskLevel: orig.isFromProtectedGroup ? 'cross-group' : 'normal',
          tabId,
          title: tab.title,
          url: tab.url,
          host: tab.host,
          favIconUrl: tab.favIconUrl,
          originLabel: orig.originLabel,
          actionLabel: closeAfter
            ? (isEn
                ? `📎 Stash & Close${args.tag ? ` (#${args.tag})` : ''}`
                : `📎 收进暂存箱并关闭${args.tag ? ` (#${args.tag})` : ''}`)
            : (isEn ? '📎 Copy to Vault' : `📎 复制到暂存箱`),
          reason: args.reason || '',
          payload: {
            tabId,
            tag: args.tag || '',
            closeAfterStash: closeAfter
          }
        });
      }
    } else if (name === 'set_tabs_memory_state') {
      const ids = [...new Set((args.tabIds || []).map(Number))].filter((id) => tabById.has(id));
      const mode = args.mode === 'reload-to-memory' ? 'reload-to-memory' : 'discard-to-disk';
      for (const tabId of ids) {
        const tab = tabById.get(tabId);
        const orig = describeTabOrigin(tab);
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'set_tabs_memory_state',
          riskLevel: 'normal',
          tabId,
          title: tab.title,
          url: tab.url,
          host: tab.host,
          favIconUrl: tab.favIconUrl,
          originLabel: orig.originLabel,
          actionLabel: mode === 'discard-to-disk'
            ? (isEn ? '💾 Discard to Disk' : '💾 释放内存写到磁盘休眠')
            : (isEn ? '⚡ Reload into Memory' : '⚡ 重新唤醒加载进内存'),
          reason: args.reason || '',
          payload: { tabId, mode }
        });
      }
    } else if (name === 'move_to_quarantine') {
      const ids = [...new Set((args.tabIds || []).map(Number))].filter((id) => tabById.has(id));
      for (const tabId of ids) {
        const tab = tabById.get(tabId);
        const orig = describeTabOrigin(tab);
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'move_to_quarantine',
          riskLevel: orig.isFromProtectedGroup ? 'cross-group' : 'normal',
          tabId,
          title: tab.title,
          url: tab.url,
          host: tab.host,
          favIconUrl: tab.favIconUrl,
          originLabel: orig.originLabel,
          actionLabel: isEn ? '⏳ Move to Quarantine' : '⏳ 移入待清理组',
          reason: args.reason || '',
          payload: { tabId }
        });
      }
    } else if (name === 'open_or_restore_tabs') {
      const batchKey = `open_batch_${groupBatchSeq++}`;
      for (const rawUrl of Array.isArray(args.urls) ? args.urls : []) {
        if (!rawUrl || !/^https?:/i.test(rawUrl)) continue;
        const dom = getParsedUrlBundle(rawUrl).domainProfile;
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'open_or_restore_tabs',
          riskLevel: 'normal',
          tabId: null,
          title: rawUrl,
          url: rawUrl,
          host: dom.hostWithPort || '新网页',
          favIconUrl: '',
          originLabel: '新建标签',
          actionLabel: args.targetGroupTitle
            ? `↗ 打开并放入 [${args.targetGroupTitle}]`
            : '↗ 打开新标签页',
          reason: args.reason || '',
          payload: {
            batchKey,
            url: rawUrl,
            stashId: null,
            targetGroupTitle: args.targetGroupTitle || '',
            color: args.color || 'blue'
          }
        });
      }
      for (const sid of Array.isArray(args.stashIds) ? args.stashIds : []) {
        const st = stashById.get(sid);
        if (!st) continue;
        items.push({
          itemId: `item_${itemSeq++}`,
          checked: true,
          opType: 'open_or_restore_tabs',
          riskLevel: 'normal',
          tabId: null,
          title: st.title,
          url: st.url,
          host: st.domain || '暂存箱',
          favIconUrl: st.favIconUrl || '',
          originLabel: '来自暂存箱',
          actionLabel: args.targetGroupTitle
            ? `↗ 恢复打开并放入 [${args.targetGroupTitle}]`
            : '↗ 从暂存箱恢复打开',
          reason: args.reason || '',
          payload: {
            batchKey,
            url: st.url,
            stashId: st.id,
            targetGroupTitle: args.targetGroupTitle || '',
            color: args.color || 'blue'
          }
        });
      }
    }
  }

  const dangerCount = items.filter((i) => i.riskLevel === 'danger').length;
  const crossGroupCount = items.filter((i) => i.riskLevel === 'cross-group').length;

  return {
    planId: `plan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now(),
    source,
    userPrompt,
    summaryText:
      summaryText ||
      (source === 'external-mcp'
        ? `外部 MCP AI 请求执行 **${items.length}** 项标签页变更，请核对勾选后批准`
        : `AI 已生成包含 **${items.length}** 项操作的变更方案，请核对后执行（也可在下方继续对话调整方案）`),
    totalItems: items.length,
    dangerCount,
    crossGroupCount,
    items,
    // 保存紧凑会话历史以便用户在审批卡下方直接“继续对话修改方案”
    sessionMessages: Array.isArray(sessionMessages) ? sessionMessages.slice(-14) : null,
    rawWriteToolCalls: Array.isArray(rawWriteToolCalls) ? rawWriteToolCalls : null
  };
}
