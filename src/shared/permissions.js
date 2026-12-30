/**
 * TabPulse - 浏览器类型检测与最小按需域名授权 (optional_host_permissions)
 * 符合 Chrome Web Store / Edge Add-ons 最小权限最佳实践：
 * 安装时零“读取所有网站数据”警告，仅在用户配置并调用自定义第三方或局域网 AI 接口时按域名动态申请授权。
 */

export function detectBrowserInfo(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') {
  const s = String(ua || '');
  if (/\bEdg\//i.test(s)) {
    return {
      kind: 'edge',
      name: 'Microsoft Edge',
      extensionsUrl: 'edge://extensions',
      shortcutsUrl: 'edge://extensions/shortcuts'
    };
  }
  if (/\bBrave\//i.test(s)) {
    return {
      kind: 'brave',
      name: 'Brave',
      extensionsUrl: 'brave://extensions',
      shortcutsUrl: 'brave://extensions/shortcuts'
    };
  }
  if (/\bVivaldi\//i.test(s)) {
    return {
      kind: 'vivaldi',
      name: 'Vivaldi',
      extensionsUrl: 'vivaldi://extensions',
      shortcutsUrl: 'vivaldi://extensions/shortcuts'
    };
  }
  return {
    kind: 'chrome',
    name: 'Google Chrome',
    extensionsUrl: 'chrome://extensions',
    shortcutsUrl: 'chrome://extensions/shortcuts'
  };
}

export function extractOriginPattern(rawBaseUrl) {
  const trimmed = String(rawBaseUrl || '').trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return {
      hostname: u.hostname.toLowerCase(),
      originPattern: `${u.protocol}//${u.host}/*`
    };
  } catch {
    return null;
  }
}

/**
 * 检查并在必要时动态请求用户所填 AI 接口域名的网络访问权限（需在点击按钮等用户手势内调用）
 */
export async function ensureOriginPermissionForUrl(rawBaseUrl) {
  const parsed = extractOriginPattern(rawBaseUrl);
  if (!parsed) return { granted: false, reason: 'invalid_url' };

  // localhost 与 127.0.0.1 已在基础 host_permissions 中默认拥有权限
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
    return { granted: true, originPattern: parsed.originPattern, builtIn: true };
  }

  if (typeof chrome === 'undefined' || !chrome?.permissions?.contains) {
    return { granted: true, originPattern: parsed.originPattern, fallback: true };
  }

  const alreadyHas = await chrome.permissions.contains({ origins: [parsed.originPattern] }).catch(() => false);
  if (alreadyHas) {
    return { granted: true, originPattern: parsed.originPattern };
  }

  if (!chrome.permissions.request) {
    return { granted: false, originPattern: parsed.originPattern, reason: 'no_request_api' };
  }

  const granted = await chrome.permissions.request({ origins: [parsed.originPattern] }).catch(() => false);
  return {
    granted: Boolean(granted),
    originPattern: parsed.originPattern,
    reason: granted ? 'user_granted' : 'user_denied'
  };
}
