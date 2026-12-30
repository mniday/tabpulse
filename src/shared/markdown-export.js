/**
 * TabPulse v2.0 - 标准 GFM Markdown 链接清单导出器
 * 支持将「待清理分类卡」、「暂存箱网页列表」、「整窗会话快照」一键格式化为可粘贴到 Obsidian / Notion / GitHub / 飞书 的干净 Markdown。
 */

function escapeMdLinkTitle(rawTitle) {
  return String(rawTitle || 'Untitled')
    .replace(/\r?\n+/g, ' ')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .trim();
}

function formatIsoLocal(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatCategoryToMarkdown(category, { lang = 'zh-CN' } = {}) {
  if (!category || !Array.isArray(category.tabs)) return '';
  const heading = lang === 'en'
    ? `## 📂 ${category.title} (${category.tabs.length} tabs)`
    : `## 📂 ${category.title}（共 ${category.tabs.length} 页）`;

  const lines = [heading];
  for (const tab of category.tabs) {
    if (!tab?.url) continue;
    const idlePart = tab.idleMeta?.compactIdleText ? ` · \`${tab.idleMeta.compactIdleText}\`` : '';
    const hostPart = tab.host ? ` — \`${tab.host}\`` : '';
    lines.push(`- [${escapeMdLinkTitle(tab.title || tab.url)}](${tab.url})${hostPart}${idlePart}`);
  }
  return lines.join('\n');
}

export function formatStashToMarkdown(stashItems = [], { lang = 'zh-CN' } = {}) {
  if (!Array.isArray(stashItems) || stashItems.length === 0) return '';
  const header = lang === 'en'
    ? `# 📎 TabPulse Saved Tabs (${stashItems.length}) — ${formatIsoLocal()}`
    : `# 📎 TabPulse 暂存网页清单（共 ${stashItems.length} 条）— ${formatIsoLocal()}`;

  const lines = [header, ''];
  for (const item of stashItems) {
    if (!item?.url) continue;
    const tags = Array.isArray(item.tags) && item.tags.length > 0
      ? ` ${item.tags.map((tg) => `\`#${tg}\``).join(' ')}`
      : '';
    lines.push(`- [${escapeMdLinkTitle(item.title || item.url)}](${item.url})${tags}`);
  }
  return lines.join('\n');
}

export function formatWindowSnapshotToMarkdown(snapshot, { lang = 'zh-CN' } = {}) {
  if (!snapshot) return '';
  const createdStr = formatIsoLocal(snapshot.createdAt || Date.now());
  const titleLine = lang === 'en'
    ? `# 📸 Window Snapshot: ${snapshot.name || createdStr} (${snapshot.tabCount || 0} tabs)`
    : `# 📸 整窗会话快照：${snapshot.name || createdStr}（${snapshot.groupCount || 0} 组 · 共 ${snapshot.tabCount || 0} 页）`;

  const lines = [titleLine, ''];

  if (Array.isArray(snapshot.pinnedTabs) && snapshot.pinnedTabs.length > 0) {
    lines.push(lang === 'en' ? '## 📍 Pinned Tabs' : '## 📍 固定标签页');
    for (const pt of snapshot.pinnedTabs) {
      if (pt?.url) lines.push(`- [${escapeMdLinkTitle(pt.title || pt.url)}](${pt.url})`);
    }
    lines.push('');
  }

  for (const grp of snapshot.groups || []) {
    if (!grp || !Array.isArray(grp.tabs) || grp.tabs.length === 0) continue;
    lines.push(`## 📁 ${grp.title || (lang === 'en' ? 'Unnamed Group' : '未命名分组')} (${grp.tabs.length})`);
    for (const gt of grp.tabs) {
      if (gt?.url) lines.push(`- [${escapeMdLinkTitle(gt.title || gt.url)}](${gt.url})`);
    }
    lines.push('');
  }

  if (Array.isArray(snapshot.ungroupedTabs) && snapshot.ungroupedTabs.length > 0) {
    lines.push(lang === 'en' ? `## 📄 Ungrouped Tabs (${snapshot.ungroupedTabs.length})` : `## 📄 未分组标签 (${snapshot.ungroupedTabs.length})`);
    for (const ut of snapshot.ungroupedTabs) {
      if (ut?.url) lines.push(`- [${escapeMdLinkTitle(ut.title || ut.url)}](${ut.url})`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}
