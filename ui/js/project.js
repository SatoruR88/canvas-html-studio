// Project model: pages (HTML), stylesheets (CSS), Markdown sources, undo history and saving.
import { invoke } from './backend.js';
import { basename, isPage, relative, resolve } from './paths.js';
import { convertMarkdown, markdownCss, outputPathFor } from './markdown.js';

/**
 * page:  { path, text, baseline, modified, doc }
 *   text      source (or last serialized form while `doc` is released)
 *   baseline  serialized form as on disk; undefined = never parsed (clean), null = new file
 *   doc       parsed Document, only kept while needed
 * style: { text, saved, modified }  (saved === null for new files)
 */
export const project = {
  root: '', name: '', gen: 0,
  files: new Set(), pages: [], styles: new Map(), markdown: new Map(), skipped: [],
  current: null, dirty: false,
};

// Called whenever the dirty flag or the undo history changes.
let changed = () => {};
export const onChange = fn => { changed = fn; };

export function setDirty(value) {
  project.dirty = value;
  changed();
}

const parser = new DOMParser();
export const parseDoc = text => parser.parseFromString(String(text).replace(/^\uFEFF/, '').trimEnd(), 'text/html');

export function serialize(doc) {
  const type = doc.doctype;
  const doctype = type
    ? `<!DOCTYPE ${type.name}${type.publicId ? ` PUBLIC "${type.publicId}"` : ''}${type.systemId ? ` "${type.systemId}"` : ''}>\n`
    : '';
  return `${doctype}${doc.documentElement.outerHTML}\n`;
}

export function docOf(page) {
  if (!page.doc) {
    page.doc = parseDoc(page.text);
    if (page.baseline === undefined) page.baseline = serialize(page.doc);
  }
  return page.doc;
}

/** Frees the parsed document of a page that is no longer shown. */
export function release(page) {
  if (!page?.doc) return;
  page.text = serialize(page.doc);
  page.doc = null;
}

export const pageAt = path => project.pages.find(page => page.path === path) || null;

const pageOrder = (a, b) =>
  (/(^|\/)index\.html?$/i.test(b.path) - /(^|\/)index\.html?$/i.test(a.path)) ||
  a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path);

export function load(data) {
  Object.assign(project, {
    root: data.root, name: data.name, gen: project.gen + 1,
    files: new Set(data.files), pages: [], styles: new Map(), markdown: new Map(), skipped: data.skipped || [],
    current: null,
  });
  for (const file of data.texts) {
    if (isPage(file.path)) project.pages.push({ path: file.path, text: file.text, baseline: undefined, modified: file.modified, doc: null });
    else if (/\.css$/i.test(file.path)) project.styles.set(file.path, { text: file.text, saved: file.text, modified: file.modified });
    else project.markdown.set(file.path, file.text);
  }
  project.pages.sort(pageOrder);
  history.undo.length = 0;
  history.redo.length = 0;
  setDirty(false);
}

/** Local stylesheets linked from a page, in document order. */
export function stylesOf(page) {
  return [...docOf(page).querySelectorAll('link[rel~="stylesheet"][href]')]
    .map(link => resolve(page.path, link.getAttribute('href')))
    .filter(path => path && project.styles.has(path));
}

// ---------- undo history ----------
// entry: { kind: 'body' | 'doc' | 'css', key, before, after }

const history = { undo: [], redo: [] };
const LIMIT = 100;

export function record(entry) {
  history.undo.push(entry);
  if (history.undo.length > LIMIT) history.undo.shift();
  history.redo.length = 0;
  setDirty(true);
}

/** Writes one side of an entry into the model. Returns the entry. */
function step(from, to, useBefore) {
  const entry = from.pop();
  if (!entry) return null;
  to.push(entry);
  const value = useBefore ? entry.before : entry.after;
  if (entry.kind === 'css') project.styles.get(entry.key).text = value;
  else {
    const page = pageAt(entry.key);
    if (entry.kind === 'body') docOf(page).body.innerHTML = value;
    else { docOf(page); page.doc = parseDoc(value); }
  }
  setDirty(true);
  return { ...entry, value };
}

export const undo = () => step(history.undo, history.redo, true);
export const redo = () => step(history.redo, history.undo, false);
export const canUndo = () => history.undo.length > 0;
export const canRedo = () => history.redo.length > 0;

export function setCss(path, text) {
  const style = project.styles.get(path);
  if (!style || style.text === text) return false;
  record({ kind: 'css', key: path, before: style.text, after: text });
  style.text = text;
  return true;
}

// ---------- saving ----------

export function changedFiles() {
  const files = [];
  for (const page of project.pages) {
    if (page.baseline === undefined) continue; // never parsed, never edited
    const text = page.doc ? serialize(page.doc) : page.text;
    if (text !== page.baseline) files.push({ path: page.path, text, expected: page.modified ?? null });
  }
  for (const [path, style] of project.styles) {
    if (style.text !== style.saved) files.push({ path, text: style.text, expected: style.modified ?? null });
  }
  return files;
}

export async function save(force = false) {
  const files = changedFiles();
  if (!files.length) { setDirty(false); return { count: 0 }; }
  const result = await invoke('save_files', { files, force });
  for (const file of files) {
    const modified = result.modified[file.path] ?? null;
    const page = pageAt(file.path);
    if (page) Object.assign(page, { baseline: file.text, modified });
    else Object.assign(project.styles.get(file.path), { saved: file.text, modified });
    project.files.add(file.path);
  }
  setDirty(false);
  return result;
}

// ---------- Markdown import ----------

function uniquePath(path) {
  if (!project.files.has(path)) return path;
  const dot = path.lastIndexOf('.');
  for (let n = 2; ; n += 1) {
    const candidate = `${path.slice(0, dot)}-${n}${path.slice(dot)}`;
    if (!project.files.has(candidate)) return candidate;
  }
}

const escapeHtml = value => String(value).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** Converts every Markdown file into a new HTML page that shares one stylesheet. */
export function importMarkdown({ toc }) {
  const sources = [...project.markdown.keys()];
  if (!sources.length) return [];
  const cssPath = uniquePath('markdown.css');
  project.styles.set(cssPath, { text: markdownCss(), saved: null, modified: null });
  project.files.add(cssPath);

  const outputs = new Map();
  for (const source of sources) {
    const out = outputPathFor(source, project.files);
    project.files.add(out);
    outputs.set(source, out);
  }

  const created = [];
  for (const [source, out] of outputs) {
    const converted = convertMarkdown(project.markdown.get(source), { toc, filename: basename(source) });
    const doc = parseDoc(`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(converted.title)}</title>
${converted.description ? `<meta name="description" content="${escapeHtml(converted.description)}">\n` : ''}<link rel="stylesheet" href="${relative(out, cssPath)}">
</head>
<body>
${converted.html}
</body>
</html>`);
    // Links between Markdown files point to the converted pages.
    for (const link of doc.querySelectorAll('a[href]')) {
      const href = link.getAttribute('href');
      const target = /\.(?:md|markdown)(?:[?#]|$)/i.test(href) && outputs.get(resolve(source, href));
      if (target) link.setAttribute('href', relative(out, target) + (href.match(/#.*$/)?.[0] || ''));
    }
    const page = { path: out, text: serialize(doc), baseline: null, modified: null, doc: null };
    project.pages.push(page);
    created.push(page);
  }
  project.pages.sort(pageOrder);
  setDirty(true);
  return created;
}
