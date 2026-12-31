/**
 * TabPulse 标签管家 - 全局常量与默认配置 (v1.2)
 */

export const GITHUB_REPO_URL = 'https://github.com/mniday/tabpulse';

export const HEAT_THRESHOLDS_MS = {
  FRESH_MAX: 2 * 3600 * 1000,       // < 2h: 新鲜 (青/鼠尾草绿)
  WARM_MAX: 24 * 3600 * 1000,       // 2h ~ 24h: 温和 (芥末黄)
  STALE_MAX: 72 * 3600 * 1000       // 24h ~ 72h: 陈旧 (琥珀橙), >= 72h: 冰封 (赤陶红)
};

export const TAB_GROUP_COLORS = {
  grey:   { label: '岩石灰', hex: '#78756E', bg: '#ECEAE4' },
  blue:   { label: '石板蓝', hex: '#4A78A8', bg: '#E3EDF7' },
  red:    { label: '赤陶红', hex: '#D96B52', bg: '#FBE8E3' },
  yellow: { label: '芥末黄', hex: '#D89B32', bg: '#FCF3DF' },
  green:  { label: '鼠尾草绿', hex: '#5E8C71', bg: '#E4F0E8' },
  pink:   { label: '蔷薇粉', hex: '#C9658F', bg: '#F9E6EE' },
  purple: { label: '鸢尾紫', hex: '#7F67B8', bg: '#ECE7F8' },
  cyan:   { label: '松石青', hex: '#3D8E9B', bg: '#E1F2F5' },
  orange: { label: '琥珀橙', hex: '#D97D3A', bg: '#FCECE0' }
};

/**
 * 待清理组内存驻留策略
 * - keep-in-memory (默认): 原样保留在内存中，切回秒开零重载
 * - discard-to-disk: 释放物理内存并由浏览器写入磁盘缓存休眠 (Discard)，同时落盘保存页面快照元数据
 */
export const QUARANTINE_MEMORY_MODES = {
  'keep-in-memory': {
    label: '保留在内存中（默认 · 切换秒开不重载）',
    shortLabel: '保留在内存'
  },
  'discard-to-disk': {
    label: '释放内存并写到磁盘缓存休眠（省内存 · 点击时恢复）',
    shortLabel: '写磁盘释内存'
  }
};

/**
 * AI 思考强度选项（默认: high 高）
 */
export const REASONING_EFFORT_OPTIONS = [
  { value: 'high',   label: '高 (high · 默认推荐)' },
  { value: 'xhigh',  label: '极高 (xhigh)' },
  { value: 'medium', label: '中 (medium)' },
  { value: 'low',    label: '低 (low)' },
  { value: 'none',   label: '关闭思考 (none)' },
  { value: 'auto',   label: '不指定 / 跟随模型默认' }
];

export const AI_PROVIDER_PRESETS = {
  newapi: {
    label: 'OpenAI / New-api 兼容网关',
    baseUrl: 'https://api.openai.com/v1',
    placeholderModel: '可点右侧“获取模型列表”或手动输入'
  },
  volcengine: {
    label: '火山方舟 (Volcengine)',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    placeholderModel: 'deepseek-v3-250324 或 ep-xxxx'
  },
  deepseek: {
    label: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com/v1',
    placeholderModel: 'deepseek-reasoner'
  },
  ollama: {
    label: '本地 Ollama (免 Key)',
    baseUrl: 'http://localhost:11434/v1',
    placeholderModel: 'qwen2.5:7b'
  }
};

export const DEFAULT_SETTINGS = {
  normalStaleHours: 24,
  searchStaleHours: 2,
  autoQuarantine: true,
  quarantineMemoryMode: 'keep-in-memory', // 默认保留在内存中 ('keep-in-memory' | 'discard-to-disk')
  autoDiscardOnQuarantine: false,         // 与 quarantineMemoryMode 联动同步
  protectExistingGroups: true,
  excludePinned: true,
  excludeAudible: true,
  freezeQuarantineOnInspect: true,
  autoJoinExistingGroups: true,
  autoCreateNewClusterGroups: false,
  minClusterSize: 3,
  quarantineGroupTitle: '⏳ 待清理',
  quarantineGroupColor: 'orange',
  stripTrackingParamsOnDedupe: true,
  includeGroupedInDedupe: false,
  estimatedMbPerDiscardedTab: 55,
  undoRetentionDays: 7,                   // 操作撤销历史保存上限（天），默认 7 天，可在设置自定义
  uiLanguage: 'auto',                     // 'auto' | 'zh-CN' | 'en'
  theme: 'warm-paper', // 'warm-paper' | 'geek-dark' | 'fluent-light'
  domainRules: [],
  exemptDomainPatterns: [],               // 永久免进待清理的域名/URL通配符白名单 [{ id, pattern, note, enabled }]
  aiConfig: {
    enabled: false,
    providerPreset: 'newapi',
    baseUrl: 'https://api.openai.com/v1',
    model: '',
    fetchedModels: [],
    reasoningEffort: 'high',       // 默认思考强度为高
    timeoutSeconds: 600,           // 默认 10 分钟超时，严防高思考模型被短超时切断
    enableLocalMcpBridge: false,   // 默认按需开启，避免外部 MCP 服务未启动时浏览器记录本地端口连接拒绝错误
    mcpBridgeUserOptIn: false,
    mcpBridgePort: 17321,
    apiKey: ''
  }
};

export const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'spm', 'spm_id_from', 'vd_source', 'from_spmid', 'share_source', 'share_medium',
  'fbclid', 'gclid', 'msclkid', 'twclid', 'igshid', '_hsenc', '_hsmi', 'mc_cid', 'mc_eid',
  'ref_src', 'ref_url', 'mkt_tok', 'oly_anon_id', 'oly_enc_id'
]);

export const GENERIC_SEARCH_HOSTS = new Set([
  'www.google.com', 'google.com', 'www.google.com.hk', 'www.google.co.jp',
  'www.bing.com', 'cn.bing.com', 'bing.com',
  'www.baidu.com', 'baidu.com', 'm.baidu.com',
  'www.sogou.com', 'sogou.com',
  'duckduckgo.com', 'www.duckduckgo.com',
  'search.brave.com', 'kagi.com', 'www.so.com'
]);

export const STOPWORDS = new Set([
  '首页', '官方网站', '官网', '搜索', '百度一下', '你就知道', '必应', '谷歌',
  '知乎', '哔哩哔哩', 'bilibili', 'google', 'bing', 'baidu', 'search', 'github',
  'youtube', '登录', '注册', '欢迎', '文档', '中心', '平台', '管理', '控制台',
  '加载中', '列表', '详情', '文章', '专栏', '问题', '回答', '结果', '网页',
  'new', 'tab', 'untitled', 'page', 'home', 'index', 'html', 'htm', 'pdf',
  'com', 'cn', 'org', 'net', 'io', 'dev', 'app', 'http', 'https', 'www',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'how', 'what', 'guide',
  'docs', 'official', 'portal', 'dashboard', 'login', 'sign'
]);
