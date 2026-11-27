// The editing canvas: renders the current page in a sandboxed iframe (no scripts),
// tracks the selected element and writes DOM edits back into the page model.
import { PROTOCOL } from './backend.js';
import { dirname, encodePath, resolve } from './paths.js';
import { docOf, project, record, serialize } from './project.js';

const frame = document.getElementById('frame');
const box = document.getElementById('selection');
const boxLabel = document.getElementById('selectionLabel');

let selected = null;
let lastBody = '';
const hooks = { select: () => {}, key: () => {} };

export const onSelect = fn => { hooks.select = fn; };
export const onKey = fn => { hooks.key = fn; };
export const getSelected = () => (selected?.isConnected ? selected : null);
export const frameDoc = () => frame.contentDocument;

/** URL of a project file through the `canvas` protocol. `gen` avoids stale caches between folders. */
export const fileUrl = (path = '') => `${PROTOCOL}${project.gen}/${encodePath(path)}`;

function rewriteCssUrls(css, cssPath) {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote, ref) => {
    const path = resolve(cssPath, ref.trim());
    return path ? `url("${fileUrl(path)}")` : match;
  });
}

function previewSource(page) {
  const doc = docOf(page).cloneNode(true);
  doc.querySelectorAll('base, meta[http-equiv]').forEach(element => element.remove());
  const dir = dirname(page.path);
  const base = doc.createElement('base');
  base.setAttribute('href', fileUrl(dir ? `${dir}/` : ''));
  doc.head.prepend(base);
  // Local stylesheets are inlined so CSS edits show without saving.
  doc.querySelectorAll('link[rel~="stylesheet"][href]').forEach(link => {
    const path = resolve(page.path, link.getAttribute('href'));
    if (!path || !project.styles.has(path)) return;
    const style = doc.createElement('style');
    style.dataset.canvasCss = path;
    style.textContent = rewriteCssUrls(project.styles.get(path).text, path);
    link.replaceWith(style);
  });
  const ui = doc.createElement('style');
  ui.textContent = '[contenteditable="true"]{outline:1px dashed #336CD6;outline-offset:2px}';
  doc.head.append(ui);
  return serialize(doc).trimEnd();
}

function cleanBody() {
  const body = frame.contentDocument?.body;
  if (!body) return '';
  const clone = body.cloneNode(true);
  clone.querySelectorAll('[contenteditable]').forEach(element => element.removeAttribute('contenteditable'));
  return clone.innerHTML;
}

// ---------- element paths (child indexes from <body>) ----------

function pathOf(element) {
  const body = frame.contentDocument?.body;
  const parts = [];
  for (let node = element; node && node !== body; node = node.parentElement) {
    if (!node.parentElement) return '';
    parts.unshift([...node.parentElement.children].indexOf(node));
  }
  return parts.join('.');
}

function byPath(path) {
  const body = frame.contentDocument?.body;
  if (!body || !path) return null;
  return path.split('.').reduce((node, index) => node?.children[Number(index)], body) || null;
}

// ---------- rendering ----------

export function render(keepPath = '') {
  selected = null;
  box.hidden = true;
  const page = project.current;
  if (!page) { frame.removeAttribute('srcdoc'); hooks.select(null); return; }
  frame.onload = () => {
    const doc = frame.contentDocument;
    if (!doc?.body) return;
    doc.addEventListener('click', onClick, true);
    doc.addEventListener('dblclick', onDoubleClick, true);
    doc.addEventListener('focusout', onFocusOut, true);
    doc.addEventListener('keydown', event => hooks.key(event), true);
    doc.addEventListener('load', place, true); // images changing the layout
    frame.contentWindow.addEventListener('scroll', place, { passive: true });
    frame.contentWindow.addEventListener('resize', place);
    lastBody = cleanBody();
    select(byPath(keepPath));
  };
  frame.srcdoc = previewSource(page);
}

/** Replaces the live body (undo/redo, code edits) without reloading the frame. */
export function setBody(html) {
  const body = frame.contentDocument?.body;
  if (!body) return render();
  const path = selected ? pathOf(selected) : '';
  body.innerHTML = html;
  lastBody = cleanBody();
  select(byPath(path));
}

/** Updates an inlined stylesheet in place. */
export function refreshCss(path) {
  const style = frame.contentDocument?.querySelector(`style[data-canvas-css="${CSS.escape(path)}"]`);
  if (style) style.textContent = rewriteCssUrls(project.styles.get(path).text, path);
  place();
}

/** Copies the edited DOM into the page model and records an undo step. */
export function commit() {
  const page = project.current;
  if (!page || !frame.contentDocument?.body) return false;
  const after = cleanBody();
  if (after === lastBody) return false;
  const model = docOf(page).body;
  record({ kind: 'body', key: page.path, before: model.innerHTML, after });
  model.innerHTML = after;
  lastBody = after;
  return true;
}

// ---------- selection ----------

function selectable(target) {
  const element = target?.nodeType === 1 ? target : target?.parentElement;
  const body = frame.contentDocument?.body;
  return element && body && element !== body && body.contains(element) ? element : null;
}

export function select(element) {
  selected = element || null;
  place();
  hooks.select(selected);
}

export function place() {
  if (!selected?.isConnected) { box.hidden = true; return; }
  const rect = selected.getBoundingClientRect();
  Object.assign(box.style, {
    left: `${rect.left}px`, top: `${rect.top}px`,
    width: `${Math.max(1, rect.width)}px`, height: `${Math.max(1, rect.height)}px`,
  });
  const name = selected.tagName.toLowerCase();
  boxLabel.textContent = selected.id ? `${name}#${selected.id}` : selected.classList[0] ? `${name}.${selected.classList[0]}` : name;
  box.classList.toggle('label-below', rect.top < 20);
  box.hidden = false;
}

function onClick(event) {
  if (event.target.closest?.('[contenteditable="true"]')) return;
  event.preventDefault(); // links and buttons must not navigate
  const element = selectable(event.target);
  if (element) select(element);
}

const NOT_TEXT = /^(?:IMG|HR|BR|VIDEO|AUDIO|IFRAME|SVG|INPUT|SELECT|TEXTAREA|PICTURE|CANVAS|OBJECT|EMBED)$/i;

export function startEditing(element = selected) {
  if (!element || NOT_TEXT.test(element.tagName) || !element.textContent.trim()) return false;
  element.contentEditable = 'true';
  element.focus();
  return true;
}

function onDoubleClick(event) {
  const element = selectable(event.target);
  if (!element) return;
  event.preventDefault();
  select(element);
  startEditing(element);
}

function onFocusOut(event) {
  const element = event.target;
  if (element?.nodeType !== 1 || !element.hasAttribute('contenteditable')) return;
  element.removeAttribute('contenteditable');
  commit();
  place();
}

// ---------- edits (each followed by commit from the caller or here) ----------

const kebab = property => property.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);

export function setStyle(property, value) {
  if (!selected) return;
  if (value === '') selected.style.removeProperty(kebab(property));
  else selected.style.setProperty(kebab(property), value);
  if (!selected.getAttribute('style')) selected.removeAttribute('style');
  place();
}

export function setAttribute(name, value) {
  if (!selected) return;
  if (value === null) selected.removeAttribute(name); else selected.setAttribute(name, value);
  place();
}

export function clearStyles() {
  if (!selected) return;
  selected.removeAttribute('style');
  commit();
  select(selected);
}

export function selectParent() {
  const parent = selectable(selected?.parentElement);
  if (parent) select(parent);
}

export function move(direction) {
  if (!selected) return;
  const sibling = direction < 0 ? selected.previousElementSibling : selected.nextElementSibling;
  if (!sibling) return;
  if (direction < 0) sibling.before(selected); else sibling.after(selected);
  commit();
  select(selected);
}

export function duplicate() {
  if (!selected) return;
  const copy = selected.cloneNode(true);
  copy.removeAttribute('id');
  copy.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
  selected.after(copy);
  commit();
  select(copy);
}

export function remove() {
  if (!selected) return;
  const next = selectable(selected.nextElementSibling || selected.previousElementSibling || selected.parentElement);
  selected.remove();
  commit();
  select(next);
}

/** Inserts a new element after the selection (or at the end of <body>). */
export function insert(tag, setup) {
  const doc = frame.contentDocument;
  if (!doc?.body) return null;
  const element = doc.createElement(tag);
  setup?.(element);
  if (selected) selected.after(element); else doc.body.append(element);
  commit();
  select(element);
  return element;
}

/** Changes the tag name (heading level), keeping attributes and children. */
export function retag(tag) {
  if (!selected || selected.tagName.toLowerCase() === tag) return;
  const replacement = frame.contentDocument.createElement(tag);
  for (const attribute of selected.attributes) replacement.setAttribute(attribute.name, attribute.value);
  replacement.append(...selected.childNodes);
  selected.replaceWith(replacement);
  commit();
  select(replacement);
}
