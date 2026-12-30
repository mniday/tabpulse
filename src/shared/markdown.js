/**
 * TabPulse 标签管家 - 零外部依赖、防 XSS 的完整 GFM Markdown 渲染引擎 (v1.3)
 * 支持：
 * - GFM 表格（完整支持单元格内转义竖线 \| 、对齐方式 :---/:---:/---: 以及被模型挤在同一行的紧凑表格修复）
 * - 围栏代码块 (```lang ... ``` / ~~~) 与行内代码 (`code`)
 * - H1 ~ H6 标题、水平分割线 (--- / ***)
 * - 引用块 (> ...) 与 GitHub 提示块 (> [!NOTE] / [!TIP] / [!WARNING])
 * - 无序列表、有序列表、嵌套缩进列表与任务复选框列表 (- [x] / - [ ])
 * - 加粗 (**text**)、斜体 (*text*)、粗斜体 (***text***)、删除线 (~~text~~)、安全超链接 ([text](https://...))
 */

export function escapeHtmlSafe(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHref(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) {
    return escapeHtmlSafe(trimmed);
  }
  return '';
}

/**
 * 按未转义的 `|` 切分 GFM 表格行（保留单元格内部的 `\|` 并还原为 `|`）
 */
export function splitTableCells(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

  const cells = [];
  let cur = '';
  let inCode = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorRow(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableCells(trimmed);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseTableAlignments(sepLine) {
  return splitTableCells(sepLine).map((c) => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  });
}

/**
 * 行内 Markdown 语法渲染（先用占位符保护行内代码 `...`，防止代码/URL 内的下划线与星号被误解析）
 */
export function renderInlineMarkdown(rawText) {
  if (!rawText) return '';

  const inlineTokens = [];
  const stashToken = (html) => {
    const key = `\x00INL${inlineTokens.length}\x00`;
    inlineTokens.push(html);
    return key;
  };

  // 1. 保护行内代码 `...`
  let text = String(rawText).replace(/`([^`\n]+?)`/g, (_m, code) =>
    stashToken(`<code class="md-inline-code">${escapeHtmlSafe(code)}</code>`)
  );

  // 2. 保护显式 Markdown 链接 [label](url)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label, url) => {
    const safeUrl = sanitizeHref(url);
    const safeLabel = renderInlineFormattingOnly(escapeHtmlSafe(label));
    if (!safeUrl) return safeLabel;
    return stashToken(
      `<a class="md-link" href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`
    );
  });

  // 3. 转义剩余全部普通文本 HTML 特殊字符，并还原 Markdown 转义竖线 \|
  text = escapeHtmlSafe(text).replace(/\\\|/g, '|');

  // 4. 自动识别裸 URL (https://...)
  text = text.replace(/\b(https?:\/\/[^\s<]+[^<.,:;"')\]\s])/gi, (url) => {
    return stashToken(
      `<a class="md-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`
    );
  });

  // 5. 处理加粗、斜体、删除线
  text = renderInlineFormattingOnly(text);

  // 6. 还原占位符
  text = text.replace(/\x00INL(\d+)\x00/g, (_m, idx) => inlineTokens[Number(idx)] || '');
  return text;
}

function renderInlineFormattingOnly(escapedText) {
  let s = escapedText;
  // 粗斜体 ***text***
  s = s.replace(/\*\*\*([^\n*]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  // 加粗 **text** 或 __text__
  s = s.replace(/\*\*([^\n]+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(（])__([^\n_]+?)__(?=$|[\s).,!?:;）])/g, '$1<strong>$2</strong>');
  // 删除线 ~~text~~
  s = s.replace(/~~([^\n~]+?)~~/g, '<del>$1</del>');
  // 斜体 *text* 或 边界安全的 _text_（绝不破坏 snake_case 变量名）
  s = s.replace(/(^|[^*])\*([^\s*][^\n*]*?)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[\s(（])_([^\s_][^\n_]*?)_(?=$|[\s).,!?:;）])/g, '$1<em>$2</em>');
  return s;
}

/**
 * 找出单行文本中所有未转义、且不在行内反引号内的 `|` 索引位置
 */
function findUnescapedPipeIndices(str) {
  const indices = [];
  let inCode = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '`') {
      inCode = !inCode;
      continue;
    }
    if (ch === '\\' && i + 1 < str.length && str[i + 1] === '|') {
      i += 1;
      continue;
    }
    if (ch === '|' && !inCode) {
      indices.push(i);
    }
  }
  return indices;
}

/**
 * 预处理：修复部分大模型把 Markdown 表格与前后说明挤在同一行
 * （如 `...没有发现页面。 | tabId | 标题 | |---|---| | 1 | A \| B | || 2 | C |补充说明：...`），
 * 同时保证多行标准表格（包括含空单元格 `| a |  | c |` 的行）原封不动。
 */
function normalizeCollapsedMarkdown(src) {
  const text = String(src ?? '').replace(/\r\n?/g, '\n');
  const sepRegex = /\|(?:[ \t]*:?-{2,}:?[ \t]*\|)+/;

  return text
    .split('\n')
    .map((line) => {
      const sepMatch = line.match(sepRegex);
      if (!sepMatch) return line;

      const sepStr = sepMatch[0];
      // 若整行本身就是标准独立分隔行，绝不改动（保留正常多行表格与空单元格）
      if (line.trim() === sepStr.trim()) return line;

      const colCount = splitTableCells(sepStr).length;
      if (colCount < 1) return line;

      const beforeSep = line.slice(0, sepMatch.index);
      const afterSep = line.slice(sepMatch.index + sepStr.length);

      const beforePipes = findUnescapedPipeIndices(beforeSep);
      if (beforePipes.length < colCount + 1) return line;

      const headerStartIdx = beforePipes[beforePipes.length - (colCount + 1)];
      const proseBefore = beforeSep.slice(0, headerStartIdx).trim();
      const headerRow = beforeSep.slice(headerStartIdx).trim();

      // 按每行 colCount 个单元格（即首尾共 colCount + 1 个未转义竖线）精确切分后续数据行与尾部正文
      const rows = [];
      let cursor = 0;
      while (cursor < afterSep.length) {
        while (cursor < afterSep.length && (afterSep[cursor] === ' ' || afterSep[cursor] === '\t')) {
          cursor += 1;
        }
        if (cursor >= afterSep.length || afterSep[cursor] !== '|') {
          break;
        }
        const rem = afterSep.slice(cursor);
        const remPipes = findUnescapedPipeIndices(rem);
        if (remPipes.length < colCount + 1) {
          break;
        }
        const rowEndOffset = remPipes[colCount];
        rows.push(rem.slice(0, rowEndOffset + 1).trim());
        cursor += rowEndOffset + 1;
      }

      const proseAfter = afterSep.slice(cursor).trim();
      const parts = [];
      if (proseBefore) parts.push(proseBefore, '');
      parts.push(headerRow, sepStr.trim(), ...rows);
      if (proseAfter) parts.push('', proseAfter);
      return parts.join('\n');
    })
    .join('\n');
}

/**
 * 将完整 Markdown 文本安全渲染为语义化 HTML 字符串
 */
export function renderMarkdown(markdownSource) {
  if (!markdownSource || typeof markdownSource !== 'string') return '';

  // 1. 提取并保护多行围栏代码块 ```lang ... ``` 或 ~~~
  const codeBlocks = [];
  let normalized = String(markdownSource)
    .replace(/\r\n?/g, '\n')
    .replace(/^(```|~~~)([\w+-]*)\n([\s\S]*?)^\1\s*$/gm, (_m, _fence, lang, code) => {
      const idx = codeBlocks.length;
      const langAttr = lang ? ` data-lang="${escapeHtmlSafe(lang)}"` : '';
      const langBadge = lang ? `<div class="md-code-lang">${escapeHtmlSafe(lang)}</div>` : '';
      codeBlocks.push(
        `<div class="md-code-wrap">${langBadge}<pre class="md-pre"><code${langAttr}>${escapeHtmlSafe(
          code.replace(/\n$/, '')
        )}</code></pre></div>`
      );
      return `\n\x00CODEBLOCK_${idx}\x00\n`;
    });

  normalized = normalizeCollapsedMarkdown(normalized);
  const lines = normalized.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // 空行
    if (!trimmed) {
      i += 1;
      continue;
    }

    // 围栏代码块占位符还原
    const codeMatch = trimmed.match(/^\x00CODEBLOCK_(\d+)\x00$/);
    if (codeMatch) {
      out.push(codeBlocks[Number(codeMatch[1])] || '');
      i += 1;
      continue;
    }

    // 水平分割线
    if (/^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed)) {
      out.push('<hr class="md-hr" />');
      i += 1;
      continue;
    }

    // 标题 # ~ ######
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      out.push(`<h${level} class="md-h md-h${level}">${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // GFM 表格：当前行含 `|` 且下一行是 `|---|---|` 分隔行
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1])) {
      const headerCells = splitTableCells(trimmed);
      const aligns = parseTableAlignments(lines[i + 1]);
      const colCount = headerCells.length;
      i += 2;

      const bodyRows = [];
      while (i < lines.length) {
        const rowLine = lines[i].trim();
        if (!rowLine || !rowLine.includes('|') || /^\x00CODEBLOCK_\d+\x00$/.test(rowLine)) break;
        bodyRows.push(splitTableCells(rowLine));
        i += 1;
      }

      const thHtml = headerCells
        .map((cell, cIdx) => {
          const align = aligns[cIdx] ? ` style="text-align:${aligns[cIdx]}"` : '';
          return `<th${align}>${renderInlineMarkdown(cell)}</th>`;
        })
        .join('');

      const tbodyHtml = bodyRows
        .map((row) => {
          const tds = [];
          for (let cIdx = 0; cIdx < colCount; cIdx++) {
            const align = aligns[cIdx] ? ` style="text-align:${aligns[cIdx]}"` : '';
            tds.push(`<td${align}>${renderInlineMarkdown(row[cIdx] ?? '')}</td>`);
          }
          return `<tr>${tds.join('')}</tr>`;
        })
        .join('');

      out.push(
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbodyHtml}</tbody></table></div>`
      );
      continue;
    }

    // 引用块 > ... (支持 [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION])
    if (/^>\s?/.test(trimmed)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      let alertClass = '';
      let alertBadge = '';
      const alertMatch = quoteLines[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      if (alertMatch) {
        const kind = alertMatch[1].toUpperCase();
        alertClass = ` md-alert md-alert-${kind.toLowerCase()}`;
        const labelMap = { NOTE: '说明', TIP: '提示', IMPORTANT: '重要', WARNING: '注意', CAUTION: '高危' };
        alertBadge = `<div class="md-alert-title">${labelMap[kind] || kind}</div>`;
        quoteLines[0] = alertMatch[2];
      }
      const innerHtml = renderMarkdown(quoteLines.filter((l, idx) => idx > 0 || l).join('\n'));
      out.push(`<blockquote class="md-quote${alertClass}">${alertBadge}${innerHtml}</blockquote>`);
      continue;
    }

    // 无序列表 / 有序列表 / 任务列表 (支持缩进子列表)
    if (/^(\s*)([-*+]|\d+\.)\s+/.test(line)) {
      const listItems = [];
      const firstIsOrdered = /^\s*\d+\.\s+/.test(line);

      while (i < lines.length) {
        const cur = lines[i];
        const m = cur.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
        if (!m) break;
        const indentLevel = Math.min(3, Math.floor(m[1].replace(/\t/g, '  ').length / 2));
        let itemBody = m[3];
        let taskPrefix = '';

        const taskMatch = itemBody.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          taskPrefix = `<input type="checkbox" class="md-task-chk" disabled ${checked ? 'checked' : ''} /> `;
          itemBody = taskMatch[2];
        }

        listItems.push(
          `<li class="md-li${indentLevel > 0 ? ` md-li-indent-${indentLevel}` : ''}">${taskPrefix}${renderInlineMarkdown(
            itemBody
          )}</li>`
        );
        i += 1;
      }

      const tag = firstIsOrdered ? 'ol' : 'ul';
      out.push(`<${tag} class="md-list">${listItems.join('')}</${tag}>`);
      continue;
    }

    // 普通段落（合并连续普通文本行，行尾双空格或单换行转为 <br/> 保持大模型可读排版）
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i];
      const t = cur.trim();
      if (
        !t ||
        /^\x00CODEBLOCK_\d+\x00$/.test(t) ||
        /^(#{1,6})\s+/.test(t) ||
        /^>\s?/.test(t) ||
        /^(\s*)([-*+]|\d+\.)\s+/.test(cur) ||
        /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(t) ||
        (t.includes('|') && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(renderInlineMarkdown(t));
      i += 1;
    }
    if (paraLines.length > 0) {
      out.push(`<p class="md-p">${paraLines.join('<br/>')}</p>`);
    }
  }

  return out.join('');
}

/**
 * 剥离 Markdown 标记与表格，提取干净的单行纯文本摘要（用于撤销记录单行标题与气泡提示）
 */
export function stripMarkdownToPlain(md, maxLen = 64) {
  if (!md || typeof md !== 'string') return '';
  const cleaned = md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\|[\s:]*-{2,}[\s:|]*/g, ' ')
    .replace(/\|[^\n]+\|/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}…`;
}
