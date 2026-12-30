/**
 * TabPulse 标签管家 - 高性能混合相似页面聚类 & 现有业务组自动归队引擎
 * 优化点：
 * 1) Intl.Segmenter 分词结果 LRU 缓存（标题不变零重复分词）
 * 2) 零损倒排索引候选对剪枝（仅对共享词或同根域名的候选对计算相似度，与全矩阵 O(N^2) 结果 100% 数学等价，消除 90%+ 无效比较）
 * 3) 输入指纹结果缓存（散落标签未变化时 O(1) 秒回）
 */
import { STOPWORDS } from './constants.js';
import {
  getParsedUrlBundle,
  matchesRulePattern
} from './url-utils.js';

const zhSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
    : null;

const MAX_TOKEN_CACHE = 1200;
const tokenMemoCache = new Map();

const MAX_RESULT_LRU = 8;
const clusterResultCache = new Map();
const groupMatchResultCache = new Map();
const quarantineCatCache = new Map();

function getLru(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function setLru(map, key, val) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= MAX_RESULT_LRU) {
    map.delete(map.keys().next().value);
  }
  map.set(key, val);
}

/**
 * 带 LRU 记忆化的中英文分词器
 */
export function tokenizeText(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];
  const cached = tokenMemoCache.get(rawText);
  if (cached !== undefined) return cached;

  const cleaned = rawText
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[|_—–\-·•:：/\\()（）[\]【】<>《》"“”'‘’!?！？,，.。;；]+/g, ' ');

  const uniqueSet = new Set();
  if (zhSegmenter) {
    for (const seg of zhSegmenter.segment(cleaned)) {
      if (!seg.isWordLike) continue;
      const word = seg.segment.trim().toLowerCase();
      if (word.length < 2) continue;
      if (/^\d+$/.test(word)) continue;
      if (STOPWORDS.has(word)) continue;
      uniqueSet.add(word);
    }
  } else {
    const fallbackMatches = cleaned.toLowerCase().match(/[\u4e00-\u9fff]{2,}|[a-z][a-z0-9+#]{1,}/g) || [];
    for (let i = 0; i < fallbackMatches.length; i++) {
      const word = fallbackMatches[i];
      if (!STOPWORDS.has(word)) uniqueSet.add(word);
    }
  }

  const result = [...uniqueSet];
  if (tokenMemoCache.size >= MAX_TOKEN_CACHE) {
    tokenMemoCache.delete(tokenMemoCache.keys().next().value);
  }
  tokenMemoCache.set(rawText, result);
  return result;
}

export function buildExistingGroupProfiles(tabs = [], tabGroups = [], quarantineGroupId = -1) {
  const profiles = new Map();
  for (let i = 0; i < tabGroups.length; i++) {
    const g = tabGroups[i];
    if (!g || typeof g.id !== 'number' || g.id === quarantineGroupId) continue;
    profiles.set(g.id, {
      group: g,
      memberCount: 0,
      hostCounts: new Map(),
      rootCounts: new Map(),
      titleKeyword: (g.title || '').trim().toLowerCase()
    });
  }

  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    if (!tab || !profiles.has(tab.groupId)) continue;
    const bundle = getParsedUrlBundle(tab.url || '');
    if (bundle.isInternal) continue;

    const entry = profiles.get(tab.groupId);
    entry.memberCount += 1;

    const dom = bundle.domainProfile;
    if (!dom.hostWithPort || dom.isGenericSearchHost) continue;

    entry.hostCounts.set(dom.hostWithPort, (entry.hostCounts.get(dom.hostWithPort) || 0) + 1);
    if (dom.rootDomain) {
      entry.rootCounts.set(dom.rootDomain, (entry.rootCounts.get(dom.rootDomain) || 0) + 1);
    }
  }

  const hostOwnerScores = new Map();
  for (const entry of profiles.values()) {
    if (entry.memberCount === 0) continue;
    for (const [hostKey, count] of entry.hostCounts.entries()) {
      const ratio = count / entry.memberCount;
      if (count >= 2 || (count >= 1 && ratio >= 0.6)) {
        let arr = hostOwnerScores.get(hostKey);
        if (!arr) {
          arr = [];
          hostOwnerScores.set(hostKey, arr);
        }
        arr.push({ group: entry.group, count, ratio });
      }
    }
  }

  const learnedHostToGroup = new Map();
  for (const [hostKey, candidates] of hostOwnerScores.entries()) {
    if (candidates.length > 1) {
      candidates.sort((a, b) => b.count - a.count || b.ratio - a.ratio);
    }
    if (candidates.length === 1 || candidates[0].count > candidates[1].count) {
      learnedHostToGroup.set(hostKey, candidates[0].group);
    }
  }

  return {
    groupProfiles: profiles,
    learnedHostToGroup
  };
}

function buildGroupMatchesFingerprint(ungroupedTabs, tabGroups, allTabs, domainRules, quarantineGroupId) {
  let parts = `${quarantineGroupId}|G:${tabGroups.length}|A:${allTabs.length}|R:`;
  for (let i = 0; i < domainRules.length; i++) {
    const r = domainRules[i];
    if (r && r.enabled !== false) parts += `${r.pattern}->${r.targetGroupTitle};`;
  }
  parts += '|GList:';
  for (let i = 0; i < tabGroups.length; i++) {
    const g = tabGroups[i];
    if (g) parts += `${g.id}:${g.title};`;
  }
  parts += '|U:';
  for (let i = 0; i < ungroupedTabs.length; i++) {
    const t = ungroupedTabs[i];
    if (t) parts += `${t.id}:${t.url}:${t.title};`;
  }
  return parts;
}

export function findExistingGroupMatches({
  ungroupedTabs = [],
  tabGroups = [],
  allTabs = [],
  domainRules = [],
  quarantineGroupId = -1
}) {
  if (tabGroups.length === 0 || ungroupedTabs.length === 0) return [];

  const fp = buildGroupMatchesFingerprint(ungroupedTabs, tabGroups, allTabs, domainRules || [], quarantineGroupId);
  const cachedMatches = getLru(groupMatchResultCache, fp);
  if (cachedMatches) {
    // 替换最新 tab 引用以防上层需要最新字段
    const tabMap = new Map(ungroupedTabs.map((t) => [t.id, t]));
    return cachedMatches
      .map((m) => ({ ...m, tab: tabMap.get(m.tab.id) || m.tab }))
      .filter((m) => tabMap.has(m.tab.id));
  }

  const activeGroups = [];
  const groupByLowerTitle = new Map();
  const specificNamedGroups = [];

  for (let i = 0; i < tabGroups.length; i++) {
    const g = tabGroups[i];
    if (!g || typeof g.id !== 'number' || g.id === quarantineGroupId) continue;
    activeGroups.push(g);
    const lowerTitle = (g.title || '').trim().toLowerCase();
    if (lowerTitle) {
      groupByLowerTitle.set(lowerTitle, g);
      if (
        lowerTitle.length >= 2 &&
        lowerTitle !== '测试' &&
        lowerTitle !== 'ip'
      ) {
        specificNamedGroups.push({
          lowerTitle,
          group: g,
          allowTitleMatch: /[\u4e00-\u9fff]|^[a-z0-9]{3,}$/.test(lowerTitle)
        });
      }
    }
  }

  if (activeGroups.length === 0) return [];

  const { learnedHostToGroup } = buildExistingGroupProfiles(allTabs, activeGroups, quarantineGroupId);
  const enabledRules = [];
  for (let i = 0; i < (domainRules || []).length; i++) {
    const r = domainRules[i];
    if (r && r.enabled !== false && r.pattern && r.targetGroupTitle) {
      const targetGroup = groupByLowerTitle.get(r.targetGroupTitle.trim().toLowerCase());
      if (targetGroup) {
        enabledRules.push({ rule: r, targetGroup });
      }
    }
  }

  const matches = [];
  for (let i = 0; i < ungroupedTabs.length; i++) {
    const tab = ungroupedTabs[i];
    if (!tab) continue;
    const bundle = getParsedUrlBundle(tab.url || '');
    if (bundle.isInternal) continue;

    // 1. 用户自定义规则
    let matched = false;
    for (let j = 0; j < enabledRules.length; j++) {
      const { rule, targetGroup } = enabledRules[j];
      if (matchesRulePattern(tab, rule.pattern)) {
        matches.push({ tab, targetGroup, reason: 'rule', matchedKey: rule.pattern });
        matched = true;
        break;
      }
    }
    if (matched) continue;

    // 2. 现有组自动学习的专属域名/IP:Port 画像
    const dom = bundle.domainProfile;
    if (dom.hostWithPort && learnedHostToGroup.has(dom.hostWithPort)) {
      matches.push({
        tab,
        targetGroup: learnedHostToGroup.get(dom.hostWithPort),
        reason: 'domain-affinity',
        matchedKey: dom.hostWithPort
      });
      continue;
    }

    // 3. 组名标识亲和匹配
    if (specificNamedGroups.length > 0) {
      const lowerTabTitle = String(tab.title || '').toLowerCase();
      for (let j = 0; j < specificNamedGroups.length; j++) {
        const sg = specificNamedGroups[j];
        if (
          dom.hostWithPort.includes(sg.lowerTitle) ||
          (sg.allowTitleMatch && lowerTabTitle.includes(sg.lowerTitle))
        ) {
          matches.push({
            tab,
            targetGroup: sg.group,
            reason: 'group-name-affinity',
            matchedKey: sg.group.title
          });
          break;
        }
      }
    }
  }

  setLru(groupMatchResultCache, fp, matches);
  return matches;
}

const pathSegDecodeCache = new Map();
function tokenizePathSegment(seg) {
  let cached = pathSegDecodeCache.get(seg);
  if (cached !== undefined) return cached;
  let decoded = seg;
  try {
    if (seg.includes('%')) decoded = decodeURIComponent(seg);
  } catch {
    // ignore malformed %
  }
  cached = tokenizeText(decoded.replace(/[-_]/g, ' '));
  if (pathSegDecodeCache.size >= 800) {
    pathSegDecodeCache.delete(pathSegDecodeCache.keys().next().value);
  }
  pathSegDecodeCache.set(seg, cached);
  return cached;
}

function buildTabFeature(tab) {
  const bundle = getParsedUrlBundle(tab.url || '');
  const dom = bundle.domainProfile;
  const search = bundle.searchInfo;
  const titleTokens = tokenizeText(tab.title || '');
  const queryTokens = search.query ? tokenizeText(search.query) : [];
  const querySet = queryTokens.length > 0 ? new Set(queryTokens) : null;

  const tokenList = [];
  const seen = new Set();
  const pushUnique = (arr) => {
    for (let i = 0; i < arr.length; i++) {
      const w = arr[i];
      if (!seen.has(w)) {
        seen.add(w);
        tokenList.push(w);
      }
    }
  };

  pushUnique(queryTokens);
  pushUnique(titleTokens);
  if (dom.isFileUrl) {
    if (dom.localFolderName) {
      pushUnique(tokenizeText(dom.localFolderName));
    }
  } else {
    const segLen = Math.min(2, dom.pathSegments.length);
    for (let i = 0; i < segLen; i++) {
      pushUnique(tokenizePathSegment(dom.pathSegments[i]));
    }
  }

  return {
    tab,
    dom,
    search,
    queryTokens,
    querySet,
    tokenList
  };
}

function isStrongToken(word) {
  return word.length >= 4 || /[\u4e00-\u9fff]{2,}/.test(word);
}

function deriveClusterLabel(features, lang = 'zh-CN') {
  const isEn = lang === 'en';
  const tokenFreq = new Map();
  const hostSet = new Set();
  const repoFreq = new Map();
  const localFolderFreq = new Map();
  let fileUrlCount = 0;

  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f.dom.isFileUrl) {
      fileUrlCount += 1;
      if (f.dom.localFolderName) {
        localFolderFreq.set(f.dom.localFolderName, (localFolderFreq.get(f.dom.localFolderName) || 0) + 1);
      }
    } else if (f.dom.hostWithPort && !f.dom.isGenericSearchHost) {
      hostSet.add(f.dom.hostWithPort);
    }
    if (f.dom.repoKey && (f.dom.host === 'github.com' || f.dom.host === 'gitlab.com')) {
      repoFreq.set(f.dom.repoKey, (repoFreq.get(f.dom.repoKey) || 0) + 1);
    }
    for (let j = 0; j < f.tokenList.length; j++) {
      const tk = f.tokenList[j];
      const weight = f.querySet?.has(tk) ? 1.5 : 1;
      tokenFreq.set(tk, (tokenFreq.get(tk) || 0) + weight);
    }
  }

  if (fileUrlCount >= Math.ceil(features.length * 0.7)) {
    const rawFolder = [...localFolderFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const topFolder = rawFolder && rawFolder !== '本地文档' ? rawFolder : (isEn ? 'Local Docs' : '本地文档');
    return {
      suggestedTitle: topFolder.slice(0, 14),
      categoryBadge: isEn ? 'Local Docs' : '本地文档',
      topKeywords: [topFolder]
    };
  }

  for (const [repoKey, count] of repoFreq.entries()) {
    if (count >= Math.ceil(features.length * 0.6)) {
      const repoName = repoKey.split('/').slice(-1)[0];
      return {
        suggestedTitle: repoName.slice(0, 14),
        categoryBadge: isEn ? 'Same Repo' : '同仓库页面',
        topKeywords: [repoName]
      };
    }
  }

  const sortedTokens = [...tokenFreq.entries()]
    .filter(([, weight]) => weight >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([tk]) => tk);

  const isCrossSite = hostSet.size !== 1;

  if (sortedTokens.length >= 2) {
    const first = sortedTokens[0];
    const second = sortedTokens[1];
    const combined =
      first.includes(second) ? first :
      second.includes(first) ? second :
      `${first} · ${second}`;
    return {
      suggestedTitle: combined.slice(0, 14),
      categoryBadge: isCrossSite ? (isEn ? 'Cross-Site Topic' : '跨站同主题') : (isEn ? 'Site Topic' : '同站专题'),
      topKeywords: sortedTokens.slice(0, 3)
    };
  }

  if (sortedTokens.length === 1) {
    return {
      suggestedTitle: sortedTokens[0].slice(0, 12),
      categoryBadge: isCrossSite ? (isEn ? 'Cross-Site Topic' : '跨站同主题') : (isEn ? 'Same Site' : '同源站点'),
      topKeywords: sortedTokens
    };
  }

  if (hostSet.size === 1) {
    const onlyHost = [...hostSet][0].replace(/^www\./, '');
    const isIpOrLocal = /^((\d{1,3}\.){3}\d{1,3}|localhost)(:\d+)?$/i.test(onlyHost);
    const shortName = isIpOrLocal ? onlyHost : (onlyHost.split('.')[0] || onlyHost);
    return {
      suggestedTitle: shortName.slice(0, 15),
      categoryBadge: isEn ? 'Same Domain' : '同域名聚合',
      topKeywords: [onlyHost]
    };
  }

  return {
    suggestedTitle: isEn ? 'Similar Tabs' : '相似页面组',
    categoryBadge: isEn ? 'Similar Cluster' : '相似聚合',
    topKeywords: []
  };
}

/**
 * 第二层归类：零损倒排索引加速聚类 + 输入指纹缓存
 * 数学保证：任何非零相似度对 (i, j) 必定共享至少 1 个词元或共享非通用搜索 rootDomain，结果与 O(N^2) 全扫描 100% 一致
 */
export function clusterUngroupedTabs({ tabs = [], minClusterSize = 3, lang = 'zh-CN' }) {
  const isEn = lang === 'en';
  const threshold = Math.max(2, Number(minClusterSize) || 3);
  const validTabs = [];
  let fp = `${lang}|${threshold}|`;

  for (let i = 0; i < tabs.length; i++) {
    const t = tabs[i];
    if (!t) continue;
    const bundle = getParsedUrlBundle(t.url || '');
    if (bundle.isInternal) continue;
    validTabs.push(t);
    fp += `${t.id}:${t.url}:${t.title};`;
  }

  const n = validTabs.length;
  if (n < threshold) return [];

  const cachedClusters = getLru(clusterResultCache, fp);
  if (cachedClusters) {
    const tabMap = new Map(validTabs.map((t) => [t.id, t]));
    return cachedClusters.map((c) => ({
      ...c,
      tabs: c.tabIds.map((id) => tabMap.get(id)).filter(Boolean)
    }));
  }

  const candidates = new Array(n);
  const tokenIndex = new Map(); // token -> number[]
  const rootIndex = new Map();  // rootDomain -> number[]

  for (let i = 0; i < n; i++) {
    const feat = buildTabFeature(validTabs[i]);
    candidates[i] = feat;

    if (feat.dom.rootDomain && !feat.dom.isGenericSearchHost) {
      let bucket = rootIndex.get(feat.dom.rootDomain);
      if (!bucket) {
        bucket = [];
        rootIndex.set(feat.dom.rootDomain, bucket);
      }
      bucket.push(i);
    }

    for (let j = 0; j < feat.tokenList.length; j++) {
      const tk = feat.tokenList[j];
      let posting = tokenIndex.get(tk);
      if (!posting) {
        posting = [];
        tokenIndex.set(tk, posting);
      }
      posting.push(i);
    }
  }

  // 使用扁平 TypedArray 线性累加候选对共享词统计，避免 O(N^2) Set 交集遍历
  const totalCells = n * n;
  const sharedCounts = new Uint16Array(totalCells);
  // bit 0: hasStrongSingleToken, bit 1: hasQueryHit, bit 2: visitedCandidate
  const pairFlags = new Uint8Array(totalCells);
  const candidatePairs = []; // encoded i * n + j (i < j)

  for (const [tk, list] of tokenIndex.entries()) {
    const len = list.length;
    if (len < 2) continue;
    const strongBit = isStrongToken(tk) ? 1 : 0;

    for (let a = 0; a < len - 1; a++) {
      const i = list[a];
      const iHasQuery = candidates[i].querySet?.has(tk) ? 2 : 0;
      const rowOffset = i * n;

      for (let b = a + 1; b < len; b++) {
        const j = list[b];
        const cell = rowOffset + j;
        if ((pairFlags[cell] & 4) === 0) {
          pairFlags[cell] |= 4;
          candidatePairs.push(cell);
        }
        sharedCounts[cell] += 1;
        const jHasQuery = candidates[j].querySet?.has(tk) ? 2 : 0;
        pairFlags[cell] |= strongBit | iHasQuery | jHasQuery;
      }
    }
  }

  for (const list of rootIndex.values()) {
    const len = list.length;
    if (len < 2) continue;
    for (let a = 0; a < len - 1; a++) {
      const i = list[a];
      const rowOffset = i * n;
      for (let b = a + 1; b < len; b++) {
        const j = list[b];
        const cell = rowOffset + j;
        if ((pairFlags[cell] & 4) === 0) {
          pairFlags[cell] |= 4;
          candidatePairs.push(cell);
        }
      }
    }
  }

  const simMatrix = new Float32Array(totalCells);
  const degree = new Int32Array(n);

  for (let p = 0; p < candidatePairs.length; p++) {
    const cell = candidatePairs[p];
    const i = (cell / n) | 0;
    const j = cell - i * n;
    const a = candidates[i];
    const b = candidates[j];

    let score = 0;
    if (a.dom.repoKey && a.dom.repoKey === b.dom.repoKey && !a.dom.isGenericSearchHost) {
      score += 0.72;
    } else if (
      a.dom.hostWithPort &&
      a.dom.hostWithPort === b.dom.hostWithPort &&
      !a.dom.isGenericSearchHost
    ) {
      score += 0.52;
    } else if (
      a.dom.rootDomain &&
      a.dom.rootDomain === b.dom.rootDomain &&
      !a.dom.isGenericSearchHost
    ) {
      score += 0.36;
    }

    const sc = sharedCounts[cell];
    const flags = pairFlags[cell];
    if (sc >= 3) {
      score += 0.68;
    } else if (sc === 2) {
      score += 0.54;
    } else if (sc === 1 && (flags & 1) !== 0) {
      score += 0.36;
    }

    if (sc >= 1 && (flags & 2) !== 0) {
      score += 0.22;
    }

    simMatrix[cell] = score;
    simMatrix[j * n + i] = score;
    if (score >= 0.48) {
      degree[i] += 1;
      degree[j] += 1;
    }
  }

  const order = Array.from({ length: n }, (_, idx) => idx).sort((a, b) => degree[b] - degree[a]);
  const assigned = new Uint8Array(n);
  const clusters = [];

  for (let oi = 0; oi < n; oi++) {
    const seedIdx = order[oi];
    if (assigned[seedIdx] || degree[seedIdx] === 0) continue;
    const memberIndices = [seedIdx];
    const seedRow = seedIdx * n;

    for (let oj = 0; oj < n; oj++) {
      const candIdx = order[oj];
      if (candIdx === seedIdx || assigned[candIdx]) continue;
      if (simMatrix[seedRow + candIdx] < 0.48) continue;

      let sumSim = 0;
      for (let m = 0; m < memberIndices.length; m++) {
        sumSim += simMatrix[memberIndices[m] * n + candIdx];
      }
      if (sumSim / memberIndices.length >= 0.42) {
        memberIndices.push(candIdx);
      }
    }

    if (memberIndices.length >= threshold) {
      for (let m = 0; m < memberIndices.length; m++) assigned[memberIndices[m]] = 1;
      const memberFeatures = memberIndices.map((idx) => candidates[idx]);
      const labelInfo = deriveClusterLabel(memberFeatures, lang);
      const uniqueHosts = [
        ...new Set(
          memberFeatures
            .map((f) => {
              if (f.dom.isFileUrl) {
                const fn = f.dom.localFolderName && f.dom.localFolderName !== '本地文档'
                  ? f.dom.localFolderName
                  : (isEn ? 'Files' : '文件');
                return isEn ? `Local Folder (${fn})` : `本地目录 (${fn})`;
              }
              return f.dom.hostWithPort.replace(/^www\./, '') || f.search.engine || (isEn ? 'Web' : '网页');
            })
            .filter(Boolean)
        )
      ];

      clusters.push({
        id: `local_cluster_${memberFeatures.map((f) => f.tab.id).sort((a, b) => a - b).join('_')}`,
        source: 'local',
        suggestedTitle: labelInfo.suggestedTitle,
        categoryBadge: labelInfo.categoryBadge,
        topKeywords: labelInfo.topKeywords,
        hostsSummary: uniqueHosts.slice(0, 3).join(' / '),
        tabIds: memberFeatures.map((f) => f.tab.id),
        tabs: memberFeatures.map((f) => f.tab)
      });
    }
  }

  clusters.sort((a, b) => b.tabs.length - a.tabs.length);
  setLru(clusterResultCache, fp, clusters);
  return clusters;
}

const KNOWN_BRAND_BY_DOMAIN = new Map([
  ['aws.amazon.com', 'AWS'],
  ['amazonaws.com', 'AWS'],
  ['github.com', 'GitHub'],
  ['gitlab.com', 'GitLab'],
  ['deepseek.com', 'DeepSeek'],
  ['openai.com', 'OpenAI'],
  ['chatgpt.com', 'ChatGPT'],
  ['claude.ai', 'Claude'],
  ['anthropic.com', 'Anthropic'],
  ['huggingface.co', 'HuggingFace'],
  ['volcengine.com', '火山引擎'],
  ['aliyun.com', '阿里云'],
  ['alibabacloud.com', '阿里云'],
  ['cloudflare.com', 'Cloudflare'],
  ['vercel.com', 'Vercel'],
  ['supabase.com', 'Supabase'],
  ['zhihu.com', '知乎'],
  ['bilibili.com', 'Bilibili'],
  ['xiaohongshu.com', '小红书'],
  ['juejin.cn', '掘金'],
  ['csdn.net', 'CSDN'],
  ['stackoverflow.com', 'StackOverflow'],
  ['reddit.com', 'Reddit'],
  ['youtube.com', 'YouTube'],
  ['feishu.cn', '飞书'],
  ['larksuite.com', '飞书'],
  ['notion.so', 'Notion'],
  ['12306.cn', '12306']
]);

const UGC_OR_PORTAL_ROOTS = new Set([
  'zhihu.com',
  'bilibili.com',
  'xiaohongshu.com',
  'juejin.cn',
  'csdn.net',
  'weibo.com',
  'reddit.com',
  'youtube.com',
  'stackoverflow.com',
  'qq.com',
  '163.com',
  'sina.com.cn',
  'baidu.com',
  'google.com',
  'bing.com'
]);

function getServiceDomainKey(dom) {
  if (!dom) return '';
  const host = dom.host || '';
  if (host === 'aws.amazon.com' || host.endsWith('.aws.amazon.com') || host.endsWith('.amazonaws.com')) {
    return 'aws.amazon.com';
  }
  if (host === 'cloud.tencent.com' || host.endsWith('.cloud.tencent.com') || host.endsWith('.qcloud.com')) {
    return 'cloud.tencent.com';
  }
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host === 'localhost') {
    return dom.hostWithPort || host;
  }
  return dom.rootDomain || dom.hostWithPort || host;
}

const KNOWN_BRAND_BY_DOMAIN_EN = new Map([
  ['aws.amazon.com', 'AWS'],
  ['amazonaws.com', 'AWS'],
  ['github.com', 'GitHub'],
  ['gitlab.com', 'GitLab'],
  ['deepseek.com', 'DeepSeek'],
  ['openai.com', 'OpenAI'],
  ['chatgpt.com', 'ChatGPT'],
  ['claude.ai', 'Claude'],
  ['anthropic.com', 'Anthropic'],
  ['huggingface.co', 'HuggingFace'],
  ['volcengine.com', 'Volcengine'],
  ['aliyun.com', 'Alibaba Cloud'],
  ['alibabacloud.com', 'Alibaba Cloud'],
  ['cloudflare.com', 'Cloudflare'],
  ['vercel.com', 'Vercel'],
  ['supabase.com', 'Supabase'],
  ['zhihu.com', 'Zhihu'],
  ['bilibili.com', 'Bilibili'],
  ['xiaohongshu.com', 'Xiaohongshu'],
  ['juejin.cn', 'Juejin'],
  ['csdn.net', 'CSDN'],
  ['stackoverflow.com', 'StackOverflow'],
  ['reddit.com', 'Reddit'],
  ['youtube.com', 'YouTube'],
  ['feishu.cn', 'Lark / Feishu'],
  ['larksuite.com', 'Lark / Feishu'],
  ['notion.so', 'Notion'],
  ['12306.cn', '12306']
]);

function friendlyBrandForServiceKey(serviceKey, sampleHostWithPort = '', lang = 'zh-CN') {
  const isEn = lang === 'en';
  if (!serviceKey) return isEn ? 'Same Site' : '同站页面';
  if (serviceKey === 'cloud.tencent.com') return isEn ? 'Tencent Cloud' : '腾讯云';
  const map = isEn ? KNOWN_BRAND_BY_DOMAIN_EN : KNOWN_BRAND_BY_DOMAIN;
  if (map.has(serviceKey)) {
    return map.get(serviceKey);
  }
  if (/^((\d{1,3}\.){3}\d{1,3}|localhost)(:\d+)?$/.test(serviceKey)) {
    return isEn ? `Local ${serviceKey}` : `本地服务 ${serviceKey}`;
  }
  const base = (sampleHostWithPort || serviceKey).replace(/^www\./i, '').split('.')[0] || serviceKey;
  return base.slice(0, 14);
}

/**
 * 待清理标签多维智能分类引擎（将待清理组内散乱标签按关联度聚合，便于整类查看与批量操作）
 * 分层优先级：
 * 1) 🔗 匹配现有受保护业务组（可一键归队回原业务组，或整类清理）
 * 2) ✨ AI 语义细分主题（当用户点击过「AI 细分」时优先生效）
 * 3) 🧩 跨站同主题 / 同仓库 / 同项目聚合（minClusterSize = 2，自动吸收同一专有云/服务域名下的子页面如多区域 AWS 控制台）
 * 4) 🌐 同站点 / 同域名页面聚合（2 个及以上同站点页面）
 * 5) 🔍 独立过期搜索结果页聚合（方便一键整类关掉残留搜索页）
 * 6) 📄 其他未归类独立单页（按未打开时长从久到近兜底）
 */
export function categorizeQuarantineTabs({
  reviewTabs = [],
  tabGroups = [],
  allTabs = [],
  domainRules = [],
  quarantineGroupId = -1,
  aiClusters = [],
  lang = 'zh-CN'
}) {
  const isEn = lang === 'en';
  if (!Array.isArray(reviewTabs) || reviewTabs.length === 0) {
    return { categories: [], orderedTabIds: [] };
  }

  let fp = `${lang}|Q:${quarantineGroupId}|G:${tabGroups.length}|AI:${(aiClusters || []).length}|`;
  for (let i = 0; i < tabGroups.length; i++) {
    const g = tabGroups[i];
    if (g) fp += `${g.id}:${g.title};`;
  }
  for (let i = 0; i < (domainRules || []).length; i++) {
    const r = domainRules[i];
    if (r && r.enabled !== false) fp += `${r.pattern}->${r.targetGroupTitle};`;
  }
  for (let i = 0; i < (aiClusters || []).length; i++) {
    const ac = aiClusters[i];
    if (ac) fp += `${ac.id || ac.title}:${(ac.tabIds || []).join(',')};`;
  }
  fp += '|T:';
  for (let i = 0; i < reviewTabs.length; i++) {
    const t = reviewTabs[i];
    if (t) fp += `${t.id}:${t.url}:${t.title};`;
  }

  const tabById = new Map(reviewTabs.map((t) => [t.id, t]));
  const cached = getLru(quarantineCatCache, fp);
  if (cached) {
    const hydratedCategories = cached.categories
      .map((cat) => {
        const tabs = cat.tabIds.map((id) => tabById.get(id)).filter(Boolean);
        if (tabs.length === 0) return null;
        const oldest = tabs[0]?.idleMeta || null;
        return {
          ...cat,
          tabs,
          tabIds: tabs.map((t) => t.id),
          oldestIdleText: oldest?.idleText || '',
          oldestCompactIdle: oldest?.compactIdleText || '',
          oldestHeatLevel: oldest?.heatLevel || 'stale'
        };
      })
      .filter(Boolean);
    return {
      categories: hydratedCategories,
      orderedTabIds: hydratedCategories.flatMap((c) => c.tabIds)
    };
  }

  const assignedIds = new Set();
  const categories = [];

  const pushCategory = ({
    id,
    kind,
    badge,
    title,
    subtitle = '',
    suggestedGroupTitle = '',
    existingGroupId = null,
    existingGroupTitle = null,
    color = 'orange',
    tabs = []
  }) => {
    const cleanTabs = tabs.filter((t) => t && !assignedIds.has(t.id));
    if (cleanTabs.length === 0) return;
    cleanTabs.sort((a, b) => (b.idleMeta?.idleMs || 0) - (a.idleMeta?.idleMs || 0));
    for (const t of cleanTabs) assignedIds.add(t.id);
    const oldest = cleanTabs[0]?.idleMeta || null;
    categories.push({
      id,
      kind,
      badge,
      title,
      subtitle,
      suggestedGroupTitle: suggestedGroupTitle || title,
      existingGroupId,
      existingGroupTitle,
      color,
      tabIds: cleanTabs.map((t) => t.id),
      tabs: cleanTabs,
      oldestIdleText: oldest?.idleText || '',
      oldestCompactIdle: oldest?.compactIdleText || '',
      oldestHeatLevel: oldest?.heatLevel || 'stale'
    });
  };

  // 1. 匹配现有受保护业务组
  const existingMatches = findExistingGroupMatches({
    ungroupedTabs: reviewTabs,
    tabGroups,
    allTabs: allTabs.length > 0 ? allTabs : reviewTabs,
    domainRules,
    quarantineGroupId
  });
  if (existingMatches.length > 0) {
    const byGroup = new Map();
    for (const m of existingMatches) {
      let b = byGroup.get(m.targetGroup.id);
      if (!b) {
        b = { group: m.targetGroup, reasons: new Set(), tabs: [] };
        byGroup.set(m.targetGroup.id, b);
      }
      if (m.matchedKey) b.reasons.add(m.matchedKey);
      b.tabs.push(m.tab);
    }
    const sortedExisting = [...byGroup.values()].sort((a, b) => b.tabs.length - a.tabs.length);
    for (const item of sortedExisting) {
      const gTitle = item.group.title || (isEn ? 'Existing Group' : '现有组');
      pushCategory({
        id: `qcat_existing_${item.group.id}`,
        kind: 'existing-group',
        badge: isEn ? '🔗 Matches Group' : '🔗 匹配现有组',
        title: gTitle,
        subtitle: isEn
          ? `Matched by: ${[...item.reasons].slice(0, 2).join(' / ')}`
          : `匹配依据：${[...item.reasons].slice(0, 2).join(' / ')}`,
        suggestedGroupTitle: gTitle,
        existingGroupId: item.group.id,
        existingGroupTitle: gTitle,
        color: item.group.color || 'blue',
        tabs: item.tabs
      });
    }
  }

  // 2. 可选 AI 语义细分主题
  if (Array.isArray(aiClusters) && aiClusters.length > 0) {
    const activeGroups = tabGroups.filter((g) => g && g.id !== quarantineGroupId && g.title);
    for (const ac of aiClusters) {
      const members = (ac.tabIds || [])
        .map((id) => tabById.get(id))
        .filter((t) => t && !assignedIds.has(t.id));
      const matchedGrp = ac.matchExistingGroup
        ? activeGroups.find(
            (g) => g.title.trim().toLowerCase() === String(ac.matchExistingGroup).trim().toLowerCase()
          )
        : null;
      if (members.length >= 2 || (members.length === 1 && matchedGrp)) {
        const cTitle = ac.suggestedTitle || ac.title || (isEn ? 'AI Topic' : 'AI 细分主题');
        pushCategory({
          id: `qcat_ai_${ac.id || cTitle}`,
          kind: 'ai-topic',
          badge: isEn ? '✨ AI Topic' : '✨ AI 主题',
          title: cTitle,
          subtitle: ac.reason || '',
          suggestedGroupTitle: matchedGrp?.title || cTitle,
          existingGroupId: matchedGrp?.id || null,
          existingGroupTitle: matchedGrp?.title || null,
          color: matchedGrp?.color || ac.color || 'purple',
          tabs: members
        });
      }
    }
  }

  // 3. 本地跨站主题 / 仓库 / 项目相似聚类 (minClusterSize = 2)
  const remForTopic = reviewTabs.filter((t) => !assignedIds.has(t.id));
  if (remForTopic.length >= 2) {
    const rawTopicClusters = clusterUngroupedTabs({
      tabs: remForTopic,
      minClusterSize: 2,
      lang
    });

    const preClaimedInTopic = new Set(rawTopicClusters.flatMap((c) => c.tabIds));

    for (const tc of rawTopicClusters) {
      const memberTabs = tc.tabIds.map((id) => tabById.get(id)).filter(Boolean);
      const serviceKeys = new Set();
      let hasSearch = false;
      for (const mt of memberTabs) {
        const b = getParsedUrlBundle(mt.url || '');
        if (b.searchInfo?.isSearch) hasSearch = true;
        const sk = getServiceDomainKey(b.domainProfile);
        if (sk && !b.domainProfile.isGenericSearchHost) serviceKeys.add(sk);
      }

      // 若该簇属于单一专有服务域名（非知乎/B站等泛内容社区），自动将待清理中其余同服务子域名页面（如 AWS Lightsail/Sign-In）一并收入该类
      if (!hasSearch && serviceKeys.size === 1) {
        const onlySk = [...serviceKeys][0];
        if (!UGC_OR_PORTAL_ROOTS.has(onlySk)) {
          for (const cand of remForTopic) {
            if (preClaimedInTopic.has(cand.id) || assignedIds.has(cand.id)) continue;
            const cb = getParsedUrlBundle(cand.url || '');
            if (!cb.searchInfo?.isSearch && getServiceDomainKey(cb.domainProfile) === onlySk) {
              memberTabs.push(cand);
              preClaimedInTopic.add(cand.id);
            }
          }
        }
      }

      let displayTitle = tc.suggestedTitle || (isEn ? 'Related Topic' : '相关主题');
      if (serviceKeys.size === 1) {
        const onlySk = [...serviceKeys][0];
        const brandMap = isEn ? KNOWN_BRAND_BY_DOMAIN_EN : KNOWN_BRAND_BY_DOMAIN;
        const brand = brandMap.get(onlySk) || (onlySk === 'cloud.tencent.com' ? (isEn ? 'Tencent Cloud' : '腾讯云') : '');
        if (brand && !displayTitle.toLowerCase().includes(brand.toLowerCase())) {
          displayTitle =
            displayTitle === '相似页面组' || displayTitle === 'Similar Tabs' || displayTitle.toLowerCase() === onlySk.split('.')[0]
              ? brand
              : `${brand} · ${displayTitle}`.slice(0, 18);
        }
      }

      pushCategory({
        id: `qcat_topic_${tc.id}`,
        kind: 'topic-cluster',
        badge: `🧩 ${tc.categoryBadge || (isEn ? 'Related Topic' : '相关主题')}`,
        title: displayTitle,
        subtitle: tc.hostsSummary ? (isEn ? `Sources: ${tc.hostsSummary}` : `涉及：${tc.hostsSummary}`) : '',
        suggestedGroupTitle: displayTitle,
        color: 'orange',
        tabs: memberTabs
      });
    }
  }

  // 4. 同站点 / 同服务域名聚合（将标题词不重合但同属一个站点的 2+ 页面放到一起）
  const remForDomain = reviewTabs.filter((t) => !assignedIds.has(t.id));
  if (remForDomain.length >= 2) {
    const domainBuckets = new Map();
    for (const t of remForDomain) {
      const b = getParsedUrlBundle(t.url || '');
      if (b.isInternal || b.searchInfo?.isSearch || b.domainProfile?.isGenericSearchHost) continue;
      const sk = getServiceDomainKey(b.domainProfile);
      if (!sk) continue;
      let entry = domainBuckets.get(sk);
      if (!entry) {
        entry = { serviceKey: sk, sampleHost: b.domainProfile.hostWithPort, tabs: [] };
        domainBuckets.set(sk, entry);
      }
      entry.tabs.push(t);
    }

    const validDomainBuckets = [...domainBuckets.values()]
      .filter((b) => b.tabs.length >= 2)
      .sort((a, b) => b.tabs.length - a.tabs.length);

    for (const db of validDomainBuckets) {
      const brandTitle = friendlyBrandForServiceKey(db.serviceKey, db.sampleHost, lang);
      pushCategory({
        id: `qcat_domain_${db.serviceKey.replace(/[^a-z0-9]/gi, '_')}`,
        kind: 'domain-group',
        badge: isEn ? '🌐 Same Site' : '🌐 同站页面',
        title: brandTitle,
        subtitle: isEn ? `Domain: ${db.serviceKey}` : `同源域名：${db.serviceKey}`,
        suggestedGroupTitle: brandTitle,
        color: 'cyan',
        tabs: db.tabs
      });
    }
  }

  // 5. 残留的独立过期搜索结果页聚合
  const remSearch = reviewTabs.filter((t) => !assignedIds.has(t.id) && t.idleMeta?.isSearch);
  if (remSearch.length >= 2 || (remSearch.length === 1 && categories.length > 0)) {
    const engines = [...new Set(remSearch.map((t) => {
      const eng = t.idleMeta?.searchEngine;
      if (isEn && eng === '百度') return 'Baidu';
      if (isEn && eng === '搜狗') return 'Sogou';
      if (isEn && eng === '知乎搜索') return 'Zhihu Search';
      if (isEn && eng === 'B站搜索') return 'Bilibili Search';
      if (isEn && eng === 'GitHub 搜索') return 'GitHub Search';
      return eng;
    }).filter(Boolean))];
    pushCategory({
      id: 'qcat_expired_search',
      kind: 'expired-search',
      badge: isEn ? '🔍 Search Results' : '🔍 搜索结果',
      title: isEn ? 'Expired Searches' : '过期搜索页',
      subtitle: engines.length > 0
        ? (isEn ? `Search Engine: ${engines.join(' / ')}` : `搜索引擎：${engines.join(' / ')}`)
        : (isEn ? 'Standalone search pages, safe to close' : '独立搜索结果页，通常可整类关闭'),
      suggestedGroupTitle: isEn ? 'Searches' : '搜索记录',
      color: 'yellow',
      tabs: remSearch
    });
  }

  // 6. 其他未归类散落单页兜底
  const remOther = reviewTabs.filter((t) => !assignedIds.has(t.id));
  if (remOther.length > 0) {
    pushCategory({
      id: 'qcat_other_loose',
      kind: 'other-loose',
      badge: isEn ? '📄 Loose Tabs' : '📄 独立单页',
      title: categories.length > 0
        ? (isEn ? 'Other Uncategorized Tabs' : '其他未归类单页')
        : (isEn ? 'Stale Tabs' : '待清理页面'),
      subtitle: isEn
        ? 'Unrelated standalone pages sorted by idle time'
        : '互不相关的单独网页，按闲置时长从久到近排列',
      suggestedGroupTitle: isEn ? 'To Review' : '待整理',
      color: 'grey',
      tabs: remOther
    });
  }

  const orderedTabIds = categories.flatMap((c) => c.tabIds);
  setLru(
    quarantineCatCache,
    fp,
    {
      categories: categories.map(({ tabs, ...serializable }) => serializable),
      orderedTabIds
    }
  );

  return {
    categories,
    orderedTabIds
  };
}

export function extractSuggestedDomainRules(tabs = [], tabGroups = [], quarantineGroupId = -1) {
  const { learnedHostToGroup } = buildExistingGroupProfiles(tabs, tabGroups, quarantineGroupId);
  const rules = [];
  for (const [hostWithPort, group] of learnedHostToGroup.entries()) {
    if (!group?.title) continue;
    rules.push({
      id: `rule_${group.id}_${hostWithPort.replace(/[^a-z0-9]/gi, '_')}`,
      pattern: `*${hostWithPort}*`,
      targetGroupTitle: group.title.trim(),
      enabled: true
    });
  }
  return rules;
}
