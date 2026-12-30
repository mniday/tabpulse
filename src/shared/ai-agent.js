/**
 * TabPulse 标签管家 - 多轮会话式 AI 标签管理 Agent 引擎 (v1.3)
 * 支持三种核心交互状态机：
 * 1) 初次自然语言指令 -> 自动调用只读工具 -> 若存在歧义（多匹配页/保留方式/其余页面删留未定），调用 ask_user_question 返回结构化「选项+手动输入」提问卡！
 * 2) 用户回答提问卡 -> 在原会话上下文无缝续接，直接输出符合用户精确意图的待审批方案！
 * 3) 待审批方案原地对话修改 -> 用户在审批卡下方输入“不要建组，只保留第一个持久化免清理，其余直接删掉” -> 携带原上下文就地修订替换审批卡！
 */
import { callChatCompletion } from './ai-client.js';
import {
  toOpenAiTools,
  isReadOnlyTool,
  executeReadOnlyToolLocally,
  compileApprovalPlanFromToolCalls
} from './mcp-tools.js';

const MAX_READ_TURNS = 6;

function parseToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object') return rawArgs;
  try {
    return JSON.parse(rawArgs);
  } catch {
    return {};
  }
}

function tryParseFallbackJsonPlan(text) {
  if (!text || typeof text !== 'string') return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1].trim() : text.trim();
  if (!raw.startsWith('{')) return null;
  try {
    const obj = JSON.parse(raw);
    if (Array.isArray(obj?.toolCalls) && obj.toolCalls.length > 0) {
      return {
        summary: obj.summary || '',
        calls: obj.toolCalls.map((c) => ({
          id: `fb_${Math.random().toString(36).slice(2, 7)}`,
          name: c.name || c.tool,
          args: c.arguments || c.args || {}
        }))
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function buildSystemPrompt(windowContext) {
  const {
    enrichedTabs = [],
    tabGroups = [],
    quarantineGroupId = -1,
    stashItems = [],
    lang = 'zh-CN'
  } = windowContext;

  const groupOverview = tabGroups.map((g) => ({
    groupId: g.id,
    title: g.id === quarantineGroupId ? `⏳ Quarantine (${g.title})` : g.title,
    color: g.color,
    isQuarantine: g.id === quarantineGroupId
  }));

  const langRule =
    lang === 'en'
      ? '5. UI language is currently set to English: unless the user explicitly writes in Chinese, write all explanations, Markdown tables, and question options in clear English (prefix recommended option with "(Recommended) ").'
      : '5. 默认使用简体中文回复（推荐选项以 "(推荐) " 开头）；若用户用英文提问则用英文回复。';

  return [
    '你是 TabPulse 浏览器的全权限 AI 标签管理助手（界面完整支持 GFM Markdown 渲染，包括表格、代码块、列表与加粗）。',
    '你可以查看并规划操控当前窗口内的所有标签页（包括：未分组散落页、⏳待清理组内的网页、以及用户现有的全部业务标签组内的网页）。',
    '',
    '【关键工具选择与严禁瞎猜准则】：',
    '1. 先调只读工具（list_all_tabs 或 search_tabs，默认 scope="all"）查清真实的 tabId、标题、URL、当前所在组与是否已受📌保护，严禁编造 tabId。',
    '2. **单页持久化免清理 vs 新建标签组**：',
    '   - 当用户希望“某个/某几个网页不要自动关闭、到时间了也不要放到待清理里、持久化保留”，**不要为了 1~2 个页面擅自新建一个标签组**！本插件提供专门的 `protect_tabs_forever` 工具（📌 原地单页持久化免清理锁：自动移出待清理组、保持普通标签外观不占分组位、重启浏览器也永久不进待清理），以及 `pin_or_unpin_tabs`（固定到最左侧小图标）。',
    '3. **有歧义必先调用 `ask_user_question` 向用户提问（类似 Antigravity 交互提问卡）**：',
    '   - 例如用户说“不要把 DeepSeek 的这个网页放到待清理里”，而你查出当前有多个 DeepSeek 相关网页时：你不知道用户指哪一个、也不知道用户想用「📌原地单页持久免清理锁」还是「新建分组」、更不知道其余几个同主题网页是「直接关闭」还是「保留不动」。',
    '   - 遇到这类多候选指代不明、保护方式未指定、或其余关联页去留未定时，**必须先调用 `ask_user_question`** 给出清晰的选项（把最推荐的选项放第 1 个并以“(推荐) ”或“(Recommended) ”开头），等用户选定/补充后再执行写工具！',
    '   - 当用户意图已经非常明确无歧义时（或用户刚刚已经回答了你的提问 / 在审批卡下方给出了明确修改指令），不要重复追问，直接一次性发出所有需要的写操作工具调用！',
    '4. 输出 Markdown 表格时请确保表头、分隔行 `|---|---|` 与每一行数据各自独立换行。',
    langRule,
    `当前窗口概况：共 ${enrichedTabs.length} 个标签页，${tabGroups.length} 个标签组：${JSON.stringify(groupOverview)}，暂存箱共 ${stashItems.length} 条。`
  ].join('\n');
}

function normalizeQuestionCard(args, assistantText, userPrompt, sessionMessages, toolCallId) {
  const rawQuestions = Array.isArray(args?.questions) ? args.questions : [];
  const questions = rawQuestions
    .filter((q) => q && q.question && Array.isArray(q.options) && q.options.length > 0)
    .map((q, idx) => ({
      id: q.id || `q_${idx + 1}`,
      question: String(q.question).trim(),
      multiSelect: Boolean(q.multiSelect),
      options: q.options.map((opt) => String(opt || '').trim()).filter(Boolean)
    }));

  if (questions.length === 0) return null;

  return {
    questionId: `ask_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now(),
    userPrompt,
    contextSummary: String(args.contextSummary || assistantText || '请确认以下细节以便为你生成精准方案：').trim(),
    questions,
    toolCallId,
    sessionMessages
  };
}

/**
 * 通用多轮 Agent 执行循环（可供初次指令、回答提问后续接、以及审批单原地改方案复用）
 */
async function runAiAgentLoop({
  messages,
  userPromptLabel,
  aiConfig,
  windowContext,
  fetchImpl = fetch
}) {
  const {
    enrichedTabs = [],
    tabGroups = [],
    quarantineGroupId = -1,
    stashItems = [],
    lang = 'zh-CN'
  } = windowContext;
  const isEn = lang === 'en';

  const tools = toOpenAiTools({ includeAskUser: true });
  const readTrace = [];
  const pendingWriteCalls = [];
  let finalAssistantText = '';

  for (let turn = 0; turn < MAX_READ_TURNS; turn++) {
    const respData = await callChatCompletion({
      aiConfig,
      messages,
      tools,
      toolChoice: 'auto',
      fetchImpl
    });

    const choiceMsg = respData?.choices?.[0]?.message;
    if (!choiceMsg) {
      throw new Error('AI 未返回有效响应消息');
    }

    const assistantContent = String(choiceMsg.content || '').trim();
    if (assistantContent) {
      finalAssistantText = assistantContent;
    }

    let rawToolCalls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : [];

    if (rawToolCalls.length === 0 && assistantContent) {
      const fb = tryParseFallbackJsonPlan(assistantContent);
      if (fb) {
        if (fb.summary) finalAssistantText = fb.summary;
        rawToolCalls = fb.calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args) }
        }));
      }
    }

    if (rawToolCalls.length === 0) {
      messages.push({ role: 'assistant', content: assistantContent });
      break;
    }

    messages.push({
      role: 'assistant',
      content: choiceMsg.content || null,
      tool_calls: rawToolCalls
    });

    let askQuestionCall = null;
    let hasWriteInThisTurn = false;

    for (const tc of rawToolCalls) {
      const fnName = tc?.function?.name;
      const args = parseToolArgs(tc?.function?.arguments);
      if (!fnName) continue;

      if (fnName === 'ask_user_question') {
        askQuestionCall = { id: tc.id || `ask_call_${turn}`, args };
        continue;
      }

      if (isReadOnlyTool(fnName)) {
        const resultObj = executeReadOnlyToolLocally(fnName, args, windowContext);
        readTrace.push({
          tool: fnName,
          args,
          summary:
            fnName === 'list_all_tabs'
              ? isEn
                ? `Scanned ${resultObj.totalCount} tabs`
                : `扫描了 ${resultObj.totalCount} 个标签页`
              : fnName === 'search_tabs'
                ? isEn
                  ? `Keywords [${(resultObj.keywordsUsed || []).join(', ')}] matched ${resultObj.matchedCount} tabs`
                  : `检索关键词 [${(resultObj.keywordsUsed || []).join(', ')}] 命中 ${resultObj.matchedCount} 页`
                : fnName === 'list_tab_groups'
                  ? isEn
                    ? `Read ${resultObj.groupCount} tab groups`
                    : `读取了 ${resultObj.groupCount} 个标签组`
                  : isEn
                    ? `Vault search matched ${resultObj.totalMatched} items`
                    : `查询暂存箱命中 ${resultObj.totalMatched} 条`
        });
        messages.push({
          role: 'tool',
          tool_call_id: tc.id || `call_${turn}`,
          content: JSON.stringify(resultObj)
        });
      } else {
        hasWriteInThisTurn = true;
        pendingWriteCalls.push({
          id: tc.id || `write_${turn}_${pendingWriteCalls.length}`,
          name: fnName,
          args
        });
      }
    }

    // 若 AI 发起了 ask_user_question 提问（且如果同轮还有其他未响应 tool_calls，补齐占位 tool 响应以保持 OpenAI 消息协议合法）
    if (askQuestionCall) {
      for (const tc of rawToolCalls) {
        const fnName = tc?.function?.name;
        if (fnName && fnName !== 'ask_user_question' && !isReadOnlyTool(fnName)) {
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify({ skipped: true, reason: '等待用户先回答澄清问题' })
          });
        }
      }
      const questionCard = normalizeQuestionCard(
        askQuestionCall.args,
        finalAssistantText,
        userPromptLabel,
        messages,
        askQuestionCall.id
      );
      if (questionCard) {
        return {
          status: 'needs_clarification',
          summaryText: questionCard.contextSummary,
          readTrace,
          questionCard,
          approvalPlan: null
        };
      }
    }

    if (hasWriteInThisTurn) {
      break;
    }
  }

  if (pendingWriteCalls.length === 0) {
    return {
      status: 'answered_only',
      summaryText: finalAssistantText || '已完成检查，当前没有需要修改的标签页。',
      readTrace,
      questionCard: null,
      approvalPlan: null
    };
  }

  const approvalPlan = compileApprovalPlanFromToolCalls({
    toolCalls: pendingWriteCalls,
    summaryText: finalAssistantText,
    userPrompt: userPromptLabel,
    source: 'builtin-ai',
    sessionMessages: messages,
    rawWriteToolCalls: pendingWriteCalls,
    enrichedTabs,
    tabGroups,
    stashItems,
    quarantineGroupId,
    lang
  });

  if (approvalPlan.items.length === 0) {
    return {
      status: 'answered_only',
      summaryText: finalAssistantText || '未匹配到符合条件的有效标签页，未生成任何变更操作。',
      readTrace,
      questionCard: null,
      approvalPlan: null
    };
  }

  return {
    status: 'needs_approval',
    summaryText: approvalPlan.summaryText,
    readTrace,
    questionCard: null,
    approvalPlan
  };
}

/**
 * 入口 1：用户发起新自然语言指令
 */
export async function planTabActionsWithAi({
  userPrompt,
  aiConfig,
  windowContext,
  fetchImpl = fetch
}) {
  const promptText = String(userPrompt || '').trim();
  if (!promptText) {
    throw new Error('请输入要让 AI 执行的标签整理需求');
  }

  const messages = [
    { role: 'system', content: buildSystemPrompt(windowContext) },
    { role: 'user', content: promptText }
  ];

  return runAiAgentLoop({
    messages,
    userPromptLabel: promptText,
    aiConfig,
    windowContext,
    fetchImpl
  });
}

/**
 * 入口 2：用户提交「类 Antigravity 提问卡片」的选项与手动补充回答后，在同一会话继续生成精确方案
 */
export async function continueAiAfterQuestion({
  questionCard,
  answersPayload, // [{ question, selectedOptions: [], customText: '' }] + extraNote
  aiConfig,
  windowContext,
  fetchImpl = fetch
}) {
  const baseMessages = Array.isArray(questionCard?.sessionMessages) && questionCard.sessionMessages.length > 0
    ? structuredClone(questionCard.sessionMessages)
    : [
        { role: 'system', content: buildSystemPrompt(windowContext) },
        { role: 'user', content: questionCard?.userPrompt || '' }
      ];

  // 更新首条 system prompt 以确保最新窗口概况同步
  if (baseMessages[0]?.role === 'system') {
    baseMessages[0].content = buildSystemPrompt(windowContext);
  }

  const formattedAnswers = (answersPayload?.answers || []).map((a, idx) => {
    const picked = Array.isArray(a.selectedOptions) && a.selectedOptions.length > 0
      ? a.selectedOptions.join('；')
      : '(未勾选预设项)';
    const custom = a.customText ? ` | 用户手动补充：${a.customText}` : '';
    return `问题${idx + 1}「${a.question}」→ 用户选择：${picked}${custom}`;
  });
  if (answersPayload?.extraNote) {
    formattedAnswers.push(`用户额外说明：${answersPayload.extraNote}`);
  }
  const answerSummaryText = formattedAnswers.join('\n');

  if (questionCard?.toolCallId && baseMessages[baseMessages.length - 1]?.tool_calls) {
    baseMessages.push({
      role: 'tool',
      tool_call_id: questionCard.toolCallId,
      content: JSON.stringify({
        userAnswered: true,
        answers: answerSummaryText,
        instruction: '用户已明确回答你的提问，请严格按用户的选择与补充直接发出对应的写操作工具调用（无需再次重复提问）。'
      })
    });
  } else {
    baseMessages.push({
      role: 'user',
      content: `我对上述问题的确认回答如下：\n${answerSummaryText}\n请按此直接生成对应的操作方案。`
    });
  }

  return runAiAgentLoop({
    messages: baseMessages,
    userPromptLabel: questionCard?.userPrompt || '回答澄清问题生成方案',
    aiConfig,
    windowContext,
    fetchImpl
  });
}

/**
 * 入口 3：用户在「待审批方案卡片」下方直接输入修改意见，就地调整更新当前审批方案！
 */
export async function revisePendingApprovalPlan({
  existingPlan,
  revisionPrompt,
  aiConfig,
  windowContext,
  fetchImpl = fetch
}) {
  const feedback = String(revisionPrompt || '').trim();
  if (!feedback) {
    throw new Error('请输入你对该方案的修改要求');
  }

  let messages;
  if (Array.isArray(existingPlan?.sessionMessages) && existingPlan.sessionMessages.length > 0) {
    messages = structuredClone(existingPlan.sessionMessages);
    if (messages[0]?.role === 'system') {
      messages[0].content = buildSystemPrompt(windowContext);
    }
    // 为上一轮被拦截尚未执行的 tool_calls 补齐 tool 响应，使 OpenAI 对话消息链 100% 合法闭合
    const lastMsg = messages[messages.length - 1];
    if (lastMsg?.role === 'assistant' && Array.isArray(lastMsg.tool_calls)) {
      for (const tc of lastMsg.tool_calls) {
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify({
            executed: false,
            status: 'pending_revision',
            note: '用户暂未批准该版方案，并在下方提出了修改意见，请按新意见重新输出完整的新方案写操作工具调用。'
          })
        });
      }
    }
  } else {
    const prevSummary = (existingPlan?.items || [])
      .map((it) => `tabId=${it.tabId ?? 'N/A'} (${it.title}): ${it.originLabel} -> ${it.actionLabel}`)
      .join('\n');
    messages = [
      { role: 'system', content: buildSystemPrompt(windowContext) },
      { role: 'user', content: existingPlan?.userPrompt || '整理标签页' },
      {
        role: 'assistant',
        content: `上一版待审批方案摘要：\n${existingPlan?.summaryText || ''}\n包含动作：\n${prevSummary}`
      }
    ];
  }

  messages.push({
    role: 'user',
    content: `请修改上面的待审批方案，我的新要求是：${feedback}\n（注意：上一版方案尚未执行，请输出调整后完整的新操作工具调用；若仍有不确定的细节也可调用 ask_user_question 问我。）`
  });

  return runAiAgentLoop({
    messages,
    userPromptLabel: `${existingPlan?.userPrompt || 'AI 方案'}（修订：${feedback}）`,
    aiConfig,
    windowContext,
    fetchImpl
  });
}
