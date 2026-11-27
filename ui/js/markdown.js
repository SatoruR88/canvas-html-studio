// Small Markdown → HTML converter (CommonMark subset + tables, task lists,
// footnotes, GitHub alerts). Raw HTML in the source is escaped, never passed through.

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function stripFormatting(value) {
  return String(value || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/<[^>]*>/g, '')
    .trim();
}

function safeUrl(value) {
  const cleaned = String(value || '').trim().replace(/^<|>$/g, '').replace(/[\u0000-\u001f\u007f]/g, '');
  if (!cleaned || /^(?:javascript|vbscript|data):/i.test(cleaned)) return '';
  return cleaned;
}

function idPart(value) {
  return stripFormatting(value).normalize('NFKC').toLowerCase()
    .replace(/[^\p{Letter}\p{Number}\s_-]/gu, '')
    .trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
}

const idCounters = new WeakMap();
function uniqueId(value, used, fallback = 'section') {
  const base = idPart(value) || fallback;
  if (!used.has(base)) {
    const counters = idCounters.get(used) || new Map(); counters.set(base, 1); idCounters.set(used, counters); used.add(base); return base;
  }
  const counters = idCounters.get(used) || new Map();
  let suffix = (counters.get(base) || 1) + 1, candidate = `${base}-${suffix}`;
  while (used.has(candidate)) candidate = `${base}-${++suffix}`;
  counters.set(base, suffix); idCounters.set(used, counters); used.add(candidate); return candidate;
}

function inlineFormatting(value) {
  return value
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
}

function renderInline(source, referencedFootnotes) {
  const tokens = [];
  const stash = html => `\u0000${tokens.push(html) - 1}\u0000`;
  let text = String(source || '');

  text = text.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${escapeHtml(code)}</code>`));
  text = text.replace(/!\[([^\]]*)\]\((\S+?)(?:\s+["']([^"']*)["'])?\)/g, (_, alt, rawUrl, title) => {
    const url = safeUrl(rawUrl);
    if (!url) return escapeHtml(alt);
    return stash(`<img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}"${title ? ` title="${escapeHtml(title)}"` : ''}>`);
  });
  text = text.replace(/\[([^\]]+)\]\((\S+?)(?:\s+["']([^"']*)["'])?\)/g, (_, label, rawUrl, title) => {
    const url = safeUrl(rawUrl);
    if (!url) return escapeHtml(label);
    return stash(`<a href="${escapeHtml(url)}"${title ? ` title="${escapeHtml(title)}"` : ''}>${inlineFormatting(escapeHtml(label))}</a>`);
  });
  text = text.replace(/\[\^([^\]]+)\]/g, (_, rawId) => {
    const id = idPart(rawId) || 'note';
    referencedFootnotes.add(id);
    return stash(`<sup class="footnote-ref"><a href="#footnote-${id}" id="footnote-ref-${id}">[${escapeHtml(rawId)}]</a></sup>`);
  });

  text = inlineFormatting(escapeHtml(text));
  text = text.replace(/(^|[\s(])((?:https?:\/\/)[^\s<]+)/g, (_, prefix, url) => `${prefix}<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
  return text.replace(/\u0000(\d+)\u0000/g, (_, index) => tokens[Number(index)] || '');
}

function parseFrontMatter(source) {
  const normalized = String(source || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) return { meta: {}, body: normalized };
  const end = normalized.indexOf('\n---\n', 4);
  if (end < 0) return { meta: {}, body: normalized };
  const meta = {};
  normalized.slice(4, end).split('\n').forEach(line => {
    const match = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!match) return;
    meta[match[1].toLowerCase()] = match[2].trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_, double, single) => double ?? single ?? '');
  });
  return { meta, body: normalized.slice(end + 5) };
}

function splitTableRow(line) {
  let row = String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let current = '';
  let escaped = false;
  for (const character of row) {
    if (escaped) { current += character; escaped = false; continue; }
    if (character === '\\') { escaped = true; current += character; continue; }
    if (character === '|') { cells.push(current.trim()); current = ''; continue; }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

function isTableDivider(line) {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

function startsBlock(lines, index) {
  const line = lines[index] || '';
  const next = lines[index + 1] || '';
  return !line.trim() || /^\s*(?:`{3,}|~{3,})/.test(line) || /^#{1,6}\s+/.test(line) ||
    /^\s*>/.test(line) || /^\s*(?:[-+*]|\d+\.)\s+/.test(line) || /^\s{4}\S/.test(line) ||
    /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line) || /^\s*\[\^[^\]]+\]:/.test(line) ||
    (line.includes('|') && isTableDivider(next)) || (/^\s*(?:=+|-+)\s*$/.test(next) && line.trim());
}

function listLine(line) {
  const match = String(line || '').replace(/\t/g, '    ').match(/^(\s*)([-+*]|\d+\.)\s+(.*)$/);
  return match ? { indent: match[1].length, marker: match[2], content: match[3], ordered: /\d+\./.test(match[2]) } : null;
}

function renderList(lines, start, context, baseIndent = null) {
  const first = listLine(lines[start]);
  if (!first) return { html: '', next: start };
  const indent = baseIndent ?? first.indent, ordered = first.ordered, items = [];
  let index = start;
  while (index < lines.length) {
    const item = listLine(lines[index]);
    if (!item || item.indent < indent || (item.indent === indent && item.ordered !== ordered)) break;
    if (item.indent > indent) {
      if (!items.length) break;
      const nested = renderList(lines, index, context, item.indent);
      items[items.length - 1].nested += nested.html; index = nested.next; continue;
    }
    let content = item.content;
    const task = content.match(/^\[([ xX])\]\s+(.*)$/);
    content = task
      ? `<input type="checkbox" disabled${task[1].toLowerCase() === 'x' ? ' checked' : ''}> ${renderInline(task[2], context.referencedFootnotes)}`
      : renderInline(content, context.referencedFootnotes);
    items.push({ content, task: Boolean(task), nested: '' }); index += 1;
    while (index < lines.length && lines[index].trim() && !listLine(lines[index]) && /^\s+/.test(lines[index])) {
      items[items.length - 1].content += ` ${renderInline(lines[index].trim(), context.referencedFootnotes)}`; index += 1;
    }
  }
  const tag = ordered ? 'ol' : 'ul', taskList = items.some(item => item.task);
  return { html: `<${tag}${taskList ? ' class="task-list"' : ''}>${items.map(item => `<li${item.task ? ' class="task-item"' : ''}>${item.content}${item.nested}</li>`).join('')}</${tag}>`, next: index };
}

function parseBlocks(source, context) {
  const lines = String(source || '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const footnotes = new Map();
  const cleaned = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^\s*\[\^([^\]]+)\]:\s*(.*)$/);
    if (!match) { cleaned.push(lines[i]); continue; }
    const id = idPart(match[1]) || 'note';
    let value = match[2];
    while (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1])) value += ` ${lines[++i].trim()}`;
    footnotes.set(id, value);
  }

  const html = [];
  for (let i = 0; i < cleaned.length;) {
    const line = cleaned[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/);
    if (fence) {
      const marker = fence[1][0];
      const language = String(fence[2] || '').replace(/[^A-Za-z0-9_-]/g, '');
      const code = [];
      i += 1;
      while (i < cleaned.length && !new RegExp(`^\\s*${marker}{${fence[1].length},}\\s*$`).test(cleaned[i])) code.push(cleaned[i++]);
      if (i < cleaned.length) i += 1;
      html.push(`<pre><code${language ? ` class="language-${language}"` : ''}>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      const label = stripFormatting(heading[2]);
      const id = uniqueId(label, context.usedIds, `section-${context.headings.length + 1}`);
      context.headings.push({ level, label, id });
      html.push(`<h${level} id="${id}">${renderInline(heading[2], context.referencedFootnotes)}</h${level}>`);
      i += 1;
      continue;
    }

    if (i + 1 < cleaned.length && line.trim() && /^\s*(?:=+|-+)\s*$/.test(cleaned[i + 1])) {
      const level = cleaned[i + 1].trim()[0] === '=' ? 1 : 2;
      const label = stripFormatting(line);
      const id = uniqueId(label, context.usedIds, `section-${context.headings.length + 1}`);
      context.headings.push({ level, label, id });
      html.push(`<h${level} id="${id}">${renderInline(line, context.referencedFootnotes)}</h${level}>`);
      i += 2;
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      html.push('<hr>'); i += 1; continue;
    }

    if (line.includes('|') && i + 1 < cleaned.length && isTableDivider(cleaned[i + 1])) {
      const headers = splitTableRow(line);
      const dividers = splitTableRow(cleaned[i + 1]);
      const alignments = dividers.map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : '');
      const rows = [];
      i += 2;
      while (i < cleaned.length && cleaned[i].includes('|') && cleaned[i].trim()) rows.push(splitTableRow(cleaned[i++]));
      const cell = (tag, value, column) => `<${tag}${alignments[column] ? ` style="text-align:${alignments[column]}"` : ''}>${renderInline(value || '', context.referencedFootnotes)}</${tag}>`;
      html.push(`<div class="table-wrap"><table><thead><tr>${headers.map((value, column) => cell('th', value, column)).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${headers.map((_, column) => cell('td', row[column], column)).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quote = [];
      while (i < cleaned.length && /^\s*>/.test(cleaned[i])) quote.push(cleaned[i++].replace(/^\s*>\s?/, ''));
      const alert = quote[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i);
      if (alert) {
        const type = alert[1].toLowerCase(), labels = { note: 'NOTE', tip: 'TIP', important: 'IMPORTANT', warning: 'WARNING', caution: 'CAUTION' };
        html.push(`<aside class="markdown-alert markdown-alert-${type}"><strong>${labels[type]}</strong><div>${parseBlocks(quote.slice(1).join('\n'), { ...context, headings: [] }).html}</div></aside>`);
      } else html.push(`<blockquote>${parseBlocks(quote.join('\n'), { ...context, headings: [] }).html}</blockquote>`);
      continue;
    }

    const list = listLine(line);
    if (list) {
      const rendered = renderList(cleaned, i, context, list.indent); html.push(rendered.html); i = rendered.next;
      continue;
    }

    if (/^\s{4}\S/.test(line)) {
      const code = [];
      while (i < cleaned.length && (/^\s{4}/.test(cleaned[i]) || !cleaned[i].trim())) code.push(cleaned[i++].replace(/^\s{4}/, ''));
      html.push(`<pre><code>${escapeHtml(code.join('\n').replace(/\n+$/, ''))}</code></pre>`);
      continue;
    }

    const paragraph = [];
    while (i < cleaned.length && cleaned[i].trim() && (paragraph.length === 0 || !startsBlock(cleaned, i))) paragraph.push(cleaned[i++]);
    if (!paragraph.length) { paragraph.push(cleaned[i++]); }
    const body = paragraph.map((value, index) => {
      const hardBreak = /\s{2}$/.test(value);
      const rendered = renderInline(value.replace(/\s+$/, ''), context.referencedFootnotes);
      return `${rendered}${hardBreak && index < paragraph.length - 1 ? '<br>' : index < paragraph.length - 1 ? ' ' : ''}`;
    }).join('');
    html.push(`<p>${body}</p>`);
  }

  if (footnotes.size) {
    const items = [];
    for (const [id, value] of footnotes) {
      items.push(`<li id="footnote-${id}">${renderInline(value, context.referencedFootnotes)} <a class="footnote-back" href="#footnote-ref-${id}" aria-label="本文に戻る">↩</a></li>`);
    }
    html.push(`<section class="footnotes" aria-label="脚注"><hr><ol>${items.join('')}</ol></section>`);
  }
  return { html: html.join('\n') };
}

export function convertMarkdown(source, options = {}) {
  const { meta, body } = parseFrontMatter(source);
  const context = { headings: [], usedIds: new Set(), referencedFootnotes: new Set() };
  let content = parseBlocks(body, context).html;
  const sourceName = String(options.filename || 'document.md');
  const firstHeading = context.headings.find(heading => heading.level === 1);
  const fallbackTitle = sourceName.replace(/\.(?:md|markdown)$/i, '').replace(/[-_]+/g, ' ') || 'Markdown';
  const title = String(meta.title || firstHeading?.label || fallbackTitle).trim();
  const description = String(meta.description || '').trim();
  if (!firstHeading || (meta.title && firstHeading.label !== title)) {
    const id = uniqueId(title, context.usedIds, 'document-title');
    context.headings.unshift({ level: 1, label: title, id });
    content = `<h1 id="${id}">${escapeHtml(title)}</h1>\n${content}`;
  }
  const tocHeadings = context.headings.filter(heading => heading.level <= 3);
  const toc = options.toc !== false && tocHeadings.length > 1
    ? `<nav class="md-toc" aria-label="目次"><strong>目次</strong><ol>${tocHeadings.map(heading => `<li class="toc-${heading.level}"><a href="#${heading.id}">${escapeHtml(heading.label)}</a></li>`).join('')}</ol></nav>\n`
    : '';
  return { title, description, html: `<main class="md-page">\n${toc}${content}\n</main>` };
}

/** `docs/guide.md` → `docs/guide.html` (`README.md` → `index.html`), avoiding names in `occupied`. */
export function outputPathFor(path, occupied) {
  const slash = path.lastIndexOf('/');
  const directory = path.slice(0, slash + 1);
  const stem = path.slice(slash + 1).replace(/\.(?:md|markdown)$/i, '') || 'document';
  const preferred = `${directory}${/^readme$/i.test(stem) ? 'index' : stem}.html`;
  if (!occupied.has(preferred)) return preferred;
  let candidate = `${directory}${stem}-md.html`;
  for (let n = 2; occupied.has(candidate); n += 1) candidate = `${directory}${stem}-md-${n}.html`;
  return candidate;
}

export function markdownCss() {
  return `*{box-sizing:border-box}
body{margin:0;background:#fff;color:#22252a;font:16px/1.75 system-ui,-apple-system,"Segoe UI","Yu Gothic UI",sans-serif}
.md-page{max-width:780px;margin:0 auto;padding:48px 24px 72px}
.md-page h1,.md-page h2,.md-page h3,.md-page h4{line-height:1.3;scroll-margin-top:16px}
.md-page h1{font-size:2.1rem;margin:0 0 1em}
.md-page h2{font-size:1.5rem;margin:2em 0 .6em;padding-bottom:.3em;border-bottom:1px solid #e5e5e7}
.md-page h3{font-size:1.2rem;margin:1.6em 0 .5em}
.md-page p,.md-page ul,.md-page ol,.md-page blockquote,.md-page pre,.table-wrap,.markdown-alert{margin:0 0 1.2em}
.md-page a{color:#336cd6}
.md-page img{display:block;max-width:100%;height:auto;margin:1.4em auto}
.md-page blockquote{margin-left:0;padding:.2em 1em;border-left:3px solid #e5e5e7;color:#575b63}
.md-page code{padding:.1em .3em;border-radius:3px;background:#f7f7f8;font:.9em ui-monospace,Consolas,monospace}
.md-page pre{overflow:auto;padding:14px 16px;border:1px solid #e5e5e7;border-radius:4px;background:#f7f7f8}
.md-page pre code{padding:0;background:none}
.table-wrap{overflow-x:auto}
.md-page table{width:100%;border-collapse:collapse;font-size:.95em}
.md-page th,.md-page td{padding:8px 10px;border:1px solid #e5e5e7}
.md-page th{background:#f7f7f8}
.md-page hr{margin:2em 0;border:0;border-top:1px solid #e5e5e7}
.markdown-alert{padding:10px 14px;border:1px solid #e5e5e7;border-left:3px solid #336cd6;border-radius:4px}
.markdown-alert>strong{display:block;font-size:.8em;letter-spacing:.05em;color:#336cd6}
.markdown-alert p:last-child{margin-bottom:0}
.task-list{padding-left:.2em;list-style:none}
.md-toc{margin:0 0 2em;padding:12px 16px;border:1px solid #e5e5e7;border-radius:4px;font-size:.9em}
.md-toc ol{margin:6px 0 0;padding:0;list-style:none}
.md-toc .toc-2{padding-left:12px}.md-toc .toc-3{padding-left:24px}
.footnotes{margin-top:3em;color:#575b63;font-size:.9em}
`;
}
