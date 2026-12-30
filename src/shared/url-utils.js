/**
 * TabPulse 标签管家 - 高性能单次解析 URL 缓存、搜索页识别与预编译规则匹配
 * 优化点：每个唯一 URL 仅执行 1 次 new URL() 解析并缓存全部衍生特征，消除 9x 重复解析与正则重复编译
 */
import { TRACKING_PARAMS, GENERIC_SEARCH_HOSTS } from './constants.js';

const MAX_URL_BUNDLE_CACHE = 1600;
const urlBundleCache = new Map();

const MAX_RULE_REGEX_CACHE = 256;
const compiledRuleCache = new Map();

const MULTI_PART_TLDS = new Set([
  'com.cn', 'edu.cn', 'gov.cn', 'org.cn', 'net.cn',
  'edu.hk', 'com.hk', 'org.hk', 'gov.hk',
  'co.uk', 'ac.uk', 'co.jp', 'ne.jp', 'com.tw', 'edu.tw'
]);

const SEARCH_ENGINE_RULES = [
  {
    name: 'Google',
    testHost: (h) => /^(www\.)?google\.[a-z.]+$/i.test(h),
    testPath: (p) => p === '/search' || p === '/',
    params: ['q']
  },
  {
    name: 'Bing',
    testHost: (h) => /^(www\.|cn\.)?bing\.com$/i.test(h),
    testPath: (p) => p.startsWith('/search'),
    params: ['q']
  },
  {
    name: '百度',
    testHost: (h) => /^(www\.|m\.)?baidu\.com$/i.test(h),
    testPath: (p) => p === '/s' || p.startsWith('/baidu'),
    params: ['wd', 'word', 'kw']
  },
  {
    name: '搜狗',
    testHost: (h) => /^(www\.)?sogou\.com$/i.test(h),
    testPath: (p) => p.startsWith('/web') || p.startsWith('/sogou'),
    params: ['query']
  },
  {
    name: 'DuckDuckGo',
    testHost: (h) => /^(www\.)?duckduckgo\.com$/i.test(h),
    testPath: () => true,
    params: ['q']
  },
  {
    name: 'Brave / Kagi',
    testHost: (h) => h === 'search.brave.com' || h === 'kagi.com',
    testPath: (p) => p.startsWith('/search'),
    params: ['q']
  },
  {
    name: '知乎搜索',
    testHost: (h) => /^(www\.)?zhihu\.com$/i.test(h),
    testPath: (p) => p.startsWith('/search'),
    params: ['q']
  },
  {
    name: 'B站搜索',
    testHost: (h) => h === 'search.bilibili.com',
    testPath: () => true,
    params: ['keyword']
  },
  {
    name: 'GitHub 搜索',
    testHost: (h) => h === 'github.com',
    testPath: (p) => p === '/search',
    params: ['q']
  }
];

const EMPTY_SEARCH_INFO = Object.freeze({ isSearch: false, engine: null, query: '' });
const EMPTY_DOMAIN_PROFILE = Object.freeze({
  host: '',
  hostWithPort: '',
  rootDomain: '',
  pathSegments: Object.freeze([]),
  repoKey: '',
  isFileUrl: false,
  localFolderName: '',
  isLocalService: false,
  isGenericSearchHost: false
});

function safeDecodeSegment(seg) {
  if (!seg) return '';
  try {
    return seg.includes('%') ? decodeURIComponent(seg) : seg;
  } catch {
    return seg;
  }
}

export function extractRootDomain(hostname) {
  if (!hostname) return '';
  const h = hostname.toLowerCase();
  if (h === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) {
    return h;
  }
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

function computeUrlBundle(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return {
      isNewTab: true,
      isInternal: true,
      lowerUrl: '',
      normStripped: '',
      normUnstripped: '',
      searchInfo: EMPTY_SEARCH_INFO,
      domainProfile: EMPTY_DOMAIN_PROFILE
    };
  }

  const trimmed = rawUrl.trim();
  const lower = trimmed.toLowerCase();

  const isNewTab =
    lower === '' ||
    lower === 'about:blank' ||
    lower.startsWith('edge://newtab') ||
    lower.startsWith('chrome://newtab');

  const isInternal =
    isNewTab ||
    lower.startsWith('edge://') ||
    lower.startsWith('chrome://') ||
    lower.startsWith('about:') ||
    lower.startsWith('chrome-extension://') ||
    lower.startsWith('extension://') ||
    lower.startsWith('devtools://') ||
    lower.startsWith('view-source:');

  if (isInternal && !lower.startsWith('http:') && !lower.startsWith('https:') && !lower.startsWith('file:')) {
    return {
      isNewTab,
      isInternal: true,
      lowerUrl: lower,
      normStripped: trimmed,
      normUnstripped: trimmed,
      searchInfo: EMPTY_SEARCH_INFO,
      domainProfile: EMPTY_DOMAIN_PROFILE
    };
  }

  try {
    const u = new URL(trimmed);
    const protocol = u.protocol;
    if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'file:') {
      return {
        isNewTab,
        isInternal,
        lowerUrl: lower,
        normStripped: trimmed,
        normUnstripped: trimmed,
        searchInfo: EMPTY_SEARCH_INFO,
        domainProfile: EMPTY_DOMAIN_PROFILE
      };
    }

    const host = u.hostname.toLowerCase();
    u.hostname = host;
    const hostWithPort = u.port ? `${host}:${u.port}` : host;
    const lowerPath = u.pathname.toLowerCase();

    // 1. 搜索页识别 (直接复用已解析的 URL 与 searchParams)
    let searchInfo = EMPTY_SEARCH_INFO;
    if (u.search) {
      for (let i = 0; i < SEARCH_ENGINE_RULES.length; i++) {
        const rule = SEARCH_ENGINE_RULES[i];
        if (rule.testHost(host) && rule.testPath(lowerPath)) {
          for (let j = 0; j < rule.params.length; j++) {
            const val = u.searchParams.get(rule.params[j]);
            if (val && val.trim()) {
              searchInfo = { isSearch: true, engine: rule.name, query: val.trim() };
              break;
            }
          }
          if (searchInfo.isSearch) break;
        }
      }
    }

    // 2. 域名、端口与本地文件路径特征提取
    const isFileUrl = protocol === 'file:';
    const isLocalService =
      !isFileUrl &&
      (host === 'localhost' ||
        host.endsWith('.local') ||
        host.endsWith('.lan') ||
        /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ||
        Boolean(u.port));

    const pathSegments = u.pathname.split('/').map((s) => s.trim()).filter(Boolean);
    const isGenericSearchHost = GENERIC_SEARCH_HOSTS.has(host);

    let localFolderName = '';
    if (isFileUrl) {
      const parentRaw = pathSegments.length >= 2 ? pathSegments[pathSegments.length - 2] : '';
      const decodedParent = safeDecodeSegment(parentRaw);
      localFolderName = decodedParent && !/^[a-z]:$/i.test(decodedParent) ? decodedParent : '本地文档';
    }

    const rootDomain = isFileUrl
      ? `file:${localFolderName}`
      : isLocalService
        ? hostWithPort
        : extractRootDomain(host);

    let repoKey = '';
    if (isFileUrl) {
      repoKey =
        pathSegments.length >= 2
          ? `file-dir/${pathSegments.slice(0, -1).join('/').toLowerCase()}`
          : 'file-dir/root';
    } else if ((host === 'github.com' || host === 'gitlab.com' || host === 'gitee.com') && pathSegments.length >= 2) {
      repoKey = `${host}/${pathSegments[0].toLowerCase()}/${pathSegments[1].toLowerCase()}`;
    } else if (pathSegments.length >= 1 && !isGenericSearchHost) {
      repoKey = `${hostWithPort}/${pathSegments[0].toLowerCase()}`;
    }

    const domainProfile = {
      host,
      hostWithPort,
      rootDomain,
      pathSegments,
      repoKey,
      isFileUrl,
      localFolderName,
      isLocalService,
      isGenericSearchHost
    };

    // 3. URL 规范化（保留 SPA #/ 与 #! 路由，剥离普通锚点）
    if (u.hash && !u.hash.startsWith('#/') && !u.hash.startsWith('#!')) {
      u.hash = '';
    }
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.replace(/\/+$/, '');
    }

    let normUnstripped = '';
    let normStripped = '';

    if (!u.search) {
      normUnstripped = u.toString();
      normStripped = normUnstripped;
    } else {
      u.searchParams.sort();
      normUnstripped = u.toString();

      let deletedAny = false;
      for (const key of [...u.searchParams.keys()]) {
        const lk = key.toLowerCase();
        if (TRACKING_PARAMS.has(lk) || lk.startsWith('utm_')) {
          u.searchParams.delete(key);
          deletedAny = true;
        }
      }
      normStripped = deletedAny ? u.toString() : normUnstripped;
    }

    return {
      isNewTab,
      isInternal,
      lowerUrl: lower,
      normStripped,
      normUnstripped,
      searchInfo,
      domainProfile
    };
  } catch {
    return {
      isNewTab,
      isInternal,
      lowerUrl: lower,
      normStripped: trimmed,
      normUnstripped: trimmed,
      searchInfo: EMPTY_SEARCH_INFO,
      domainProfile: EMPTY_DOMAIN_PROFILE
    };
  }
}

/**
 * 获取单次解析并带有 LRU 容量控制的 URL 全特征包
 */
export function getParsedUrlBundle(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return computeUrlBundle('');
  }
  const cached = urlBundleCache.get(rawUrl);
  if (cached !== undefined) {
    return cached;
  }
  const bundle = computeUrlBundle(rawUrl);
  if (urlBundleCache.size >= MAX_URL_BUNDLE_CACHE) {
    const oldestKey = urlBundleCache.keys().next().value;
    urlBundleCache.delete(oldestKey);
  }
  urlBundleCache.set(rawUrl, bundle);
  return bundle;
}

export function isNewTabUrl(rawUrl) {
  return getParsedUrlBundle(rawUrl).isNewTab;
}

export function isInternalBrowserUrl(rawUrl) {
  return getParsedUrlBundle(rawUrl).isInternal;
}

export function normalizeUrlForDedupe(rawUrl, stripTracking = true) {
  const b = getParsedUrlBundle(rawUrl);
  return stripTracking ? b.normStripped : b.normUnstripped;
}

export function detectSearchPage(rawUrl) {
  return getParsedUrlBundle(rawUrl).searchInfo;
}

export function extractDomainProfile(rawUrl) {
  return getParsedUrlBundle(rawUrl).domainProfile;
}

function getCompiledRule(pattern) {
  const trimmed = String(pattern || '').trim().toLowerCase();
  if (!trimmed) return null;
  let compiled = compiledRuleCache.get(trimmed);
  if (compiled !== undefined) return compiled;

  if (trimmed.includes('*')) {
    const escaped = trimmed
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    compiled = { isWildcard: true, regex: new RegExp(escaped, 'i'), needle: trimmed };
  } else {
    compiled = { isWildcard: false, regex: null, needle: trimmed };
  }

  if (compiledRuleCache.size >= MAX_RULE_REGEX_CACHE) {
    compiledRuleCache.delete(compiledRuleCache.keys().next().value);
  }
  compiledRuleCache.set(trimmed, compiled);
  return compiled;
}

export function matchesRulePattern(tab, pattern) {
  if (!pattern || !tab) return false;
  const compiled = getCompiledRule(pattern);
  if (!compiled) return false;

  const bundle = getParsedUrlBundle(tab.url || '');
  const hostWithPort = bundle.domainProfile.hostWithPort;
  const titleLower = String(tab.title || '').toLowerCase();

  if (compiled.isWildcard) {
    return (
      compiled.regex.test(bundle.lowerUrl) ||
      compiled.regex.test(hostWithPort) ||
      compiled.regex.test(titleLower)
    );
  }

  const needle = compiled.needle;
  return (
    bundle.lowerUrl.includes(needle) ||
    hostWithPort.includes(needle) ||
    titleLower.includes(needle)
  );
}

export function getFaviconUrl(tab, runtimeGetUrlFn = null) {
  const fav = tab?.favIconUrl;
  if (fav && (fav.startsWith('http://') || fav.startsWith('https://') || fav.startsWith('data:'))) {
    return fav;
  }
  if (runtimeGetUrlFn && tab?.url && (tab.url.startsWith('http://') || tab.url.startsWith('https://'))) {
    const base = runtimeGetUrlFn('_favicon/');
    return `${base}?pageUrl=${encodeURIComponent(tab.url)}&size=32`;
  }
  return '';
}
