// App shell: sidebar commands, page switching, dialogs, shortcuts.
import { available, CONFLICT, invoke } from './backend.js';
import * as canvas from './canvas.js';
import * as inspector from './inspector.js';
import { candidates, findIssues, repair } from './check.js';
import { basename, isImage } from './paths.js';
import {
  canRedo, canUndo, docOf, importMarkdown, load, onChange, pageAt, project,
  record, redo, release, save, setCss, stylesOf, undo,
} from './project.js';

const $ = id => document.getElementById(id);
const RECENT_KEY = 'canvas-html-studio.recent';

// ---------- small DOM helpers ----------

function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (key === 'class') element.className = value;
    else if (value !== false && value != null) element.setAttribute(key, value === true ? '' : value);
  }
  element.append(...children.flat().filter(child => child != null && child !== false));
  return element;
}

const icon = name => h('span', { class: `kari-icon kari-icon--${name}`, 'aria-hidden': 'true' });
const action = (label, onclick, extra = {}) => h('button', { type: 'button', class: 'kari-action-secondary', onclick, ...extra }, label);
const note = text => h('p', { class: 'hint' }, text);

/** One row of a compact list: optional leading visual, title, detail and right-aligned actions. */
function row({ lead, title, detail, actions = [] }) {
  return h('li', { class: 'kari-list__item' }, h('div', { class: 'row' },
    lead,
    h('div', { class: 'row__text' }, h('span', { class: 'row__title' }, title), detail ? h('span', { class: 'row__detail' }, detail) : null),
    actions.length ? h('div', { class: 'kari-action-strip' }, actions) : null));
}

/** Grouped list with heading and count (kari: grouped compact rows). */
const group = (title, rows, total = rows.length) => h('section', { class: 'kari-group' },
  h('h3', { class: 'kari-group__heading' }, `${title} `, h('span', { class: 'kari-group__count' }, `(${total})`)),
  h('ul', { class: 'kari-list' }, rows));

let toastTimer = 0;
function toast(message) {
  const element = $('toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove('show'), 2800);
}

const errorText = error => String(error?.message ?? error);
const confirmDiscard = () => !project.dirty || confirm('保存していない変更があります。破棄しますか？');

// ---------- status / chrome ----------

let reportedDirty = null;
onChange(() => {
  const open = Boolean(project.root);
  $('status').hidden = !open;
  $('status').classList.toggle('kari-status--active', project.dirty);
  $('statusLabel').textContent = project.dirty ? '未保存の変更あり' : '保存済み';
  $('statusDetail').textContent = project.root;
  $('status').title = project.root;
  $('undoBtn').disabled = !canUndo();
  $('redoBtn').disabled = !canRedo();
  if (reportedDirty !== project.dirty) {
    reportedDirty = project.dirty;
    invoke('set_dirty', { dirty: project.dirty }).catch(() => {});
  }
});

function showChrome() {
  const open = Boolean(project.root);
  $('start').hidden = open;
  $('canvas').hidden = !open;
  $('inspector').hidden = !open;
  $('pageSelect').hidden = !open;
  $('projectName').textContent = open ? project.name : 'Canvas HTML Studio';
  document.querySelectorAll('[data-needs-project]').forEach(element => {
    if (element.tagName === 'BUTTON') element.disabled = !open; else element.hidden = !open;
  });
}

function renderPageSelect() {
  $('pageSelect').replaceChildren(...project.pages.map(page =>
    h('option', { value: page.path }, page.baseline === null ? `${page.path}（新規）` : page.path)));
  if (project.current) $('pageSelect').value = project.current.path;
}

// ---------- recent folders ----------

function recent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; }
}

function setRecent(list) {
  localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 8)));
  renderRecent();
}

function renderRecent() {
  const list = recent();
  $('recentGroup').hidden = !list.length;
  $('recentCount').textContent = `(${list.length})`;
  $('recentList').replaceChildren(...list.map(root => row({
    lead: icon('folder'),
    title: root.split(/[\\/]/).filter(Boolean).pop() || root,
    detail: root,
    actions: [action('開く', () => openRoot(root)), action('外す', () => setRecent(recent().filter(item => item !== root)))],
  })));
}

// ---------- opening / pages ----------

async function openFolder() {
  if (!confirmDiscard()) return;
  try {
    const root = await invoke('pick_folder');
    if (root) await openRoot(root, { confirmed: true });
  } catch (error) { toast(errorText(error)); }
}

async function openRoot(root, { confirmed = false, page = '' } = {}) {
  if (!confirmed && !confirmDiscard()) return;
  let data;
  try { data = await invoke('open_project', { root }); }
  catch (error) { toast(`開けませんでした: ${errorText(error)}`); return; }
  load(data);
  setRecent([data.root, ...recent().filter(item => item !== data.root)]);
  showChrome();
  renderPageSelect();
  const first = pageAt(page) || project.pages[0];
  if (first) showPage(first.path); else canvas.render();
  if (project.skipped.length) toast(`${project.skipped.length}件は UTF-8 以外か大きすぎるため編集できません: ${project.skipped.slice(0, 3).join(', ')}`);
  if (!first) {
    if (project.markdown.size) openMarkdown(); else toast('HTML ファイルが見つかりません');
  }
}

function showPage(path, keep = '') {
  const page = pageAt(path);
  if (!page) return;
  if (project.current && project.current !== page) {
    canvas.commit();
    release(project.current);
  }
  project.current = page;
  $('pageSelect').value = path;
  canvas.render(keep);
}

// ---------- history / save ----------

function applyHistory(result) {
  if (!result) return;
  if (result.kind === 'css') { canvas.refreshCss(result.key); return; }
  if (result.key !== project.current?.path) showPage(result.key);
  else if (result.kind === 'body') canvas.setBody(result.value);
  else canvas.render();
}

const doUndo = () => { canvas.commit(); applyHistory(undo()); };
const doRedo = () => { canvas.commit(); applyHistory(redo()); };

let saving = false;
async function doSave(force = false) {
  if (!project.root || saving) return;
  canvas.commit();
  saving = true;
  try {
    const result = await save(force);
    toast(result.count ? `${result.count}ファイルを保存しました（上書き前の内容はバックアップ済み）` : '変更はありません');
    renderPageSelect();
  } catch (error) {
    const text = errorText(error);
    if (!text.startsWith(CONFLICT)) { toast(`保存できませんでした: ${text}`); return; }
    const files = text.split('\n').slice(1);
    const list = files.slice(0, 8).join('\n') + (files.length > 8 ? `\nほか${files.length - 8}件` : '');
    if (confirm(`次のファイルはこのアプリの外で変更されています。\n${list}\n\n上書きしますか？（上書き前の内容はバックアップに残ります）`)) {
      saving = false;
      await doSave(true);
    }
  } finally {
    saving = false;
  }
}

// ---------- check ----------

function issueRow(issue) {
  const detail = `${issue.page}・${issue.tag}${issue.attribute ? ` ${issue.attribute}` : ''}`;
  if (issue.kind === 'css') return row({ title: issue.reference, detail });
  const options = candidates(issue).slice(0, 500);
  const select = h('select', { class: 'kari-input', 'aria-label': '新しい参照先' },
    options.length ? options.map(path => h('option', { value: path }, path)) : h('option', { value: '' }, '候補なし'));
  const fix = () => {
    if (!repair(issue, select.value)) return;
    if (issue.page === project.current?.path) canvas.render();
    toast('参照先を付け替えました');
    renderCheck();
  };
  return row({ title: issue.reference, detail, actions: [select, action('付け替え', fix, { disabled: !options.length })] });
}

function renderCheck() {
  const { broken, noAlt } = findIssues();
  $('checkSummary').textContent = broken.length || noAlt.length
    ? `参照切れ ${broken.length}件・代替テキストなし ${noAlt.length}件`
    : '問題は見つかりませんでした。';
  const groups = [];
  if (broken.length) groups.push(group('参照切れ', broken.slice(0, 300).map(issueRow), broken.length));
  if (noAlt.length) groups.push(group('代替テキストなし', noAlt.slice(0, 300).map(item => row({ title: item.reference, detail: item.page })), noAlt.length));
  $('checkList').replaceChildren(...groups);
}

function openCheck() {
  canvas.commit();
  renderCheck();
  $('checkDialog').showModal();
}

// ---------- backups ----------

const formatTime = id => new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(Number(id)));

async function restoreBackup(id) {
  const message = 'この保存の直前の状態にファイルを戻しますか？\n現在のファイルも新しいバックアップとして残ります。';
  if (!confirm(project.dirty ? `${message}\n未保存の編集は破棄されます。` : message)) return;
  try {
    const count = await invoke('restore_backup', { id });
    $('backupDialog').close();
    await openRoot(project.root, { confirmed: true, page: project.current?.path });
    toast(`${count}ファイルを戻しました`);
  } catch (error) { toast(errorText(error)); }
}

async function openBackups() {
  const list = $('backupList');
  list.replaceChildren(note('読み込み中…'));
  $('backupDialog').showModal();
  try {
    const backups = await invoke('list_backups');
    list.replaceChildren(backups.length
      ? group('保存前の状態', backups.map(backup => {
        const files = [...backup.changed, ...backup.added];
        const counts = [backup.changed.length && `変更 ${backup.changed.length}`, backup.added.length && `新規 ${backup.added.length}`].filter(Boolean).join('・');
        return row({
          title: formatTime(backup.id),
          detail: `${counts}　${files.slice(0, 3).join(', ')}${files.length > 3 ? ' …' : ''}`,
          actions: [action('この状態に戻す', () => restoreBackup(backup.id))],
        });
      }))
      : note('まだバックアップはありません。'));
  } catch (error) { list.replaceChildren(note(errorText(error))); }
}

// ---------- code ----------

let codeOriginal = '';

function loadCode() {
  const path = $('codeTarget').value;
  codeOriginal = path ? project.styles.get(path).text : docOf(project.current).body.innerHTML;
  $('codeEditor').value = codeOriginal;
}

function openCode() {
  if (!project.current) return;
  canvas.commit();
  $('codeTarget').replaceChildren(
    h('option', { value: '' }, `HTML 本文 — ${project.current.path}`),
    ...stylesOf(project.current).map(path => h('option', { value: path }, `CSS — ${path}`)));
  loadCode();
  $('codeDialog').showModal();
}

function applyCode() {
  const path = $('codeTarget').value;
  const text = $('codeEditor').value;
  if (text === codeOriginal) return;
  if (path) {
    if (setCss(path, text)) canvas.refreshCss(path);
  } else {
    const body = docOf(project.current).body;
    const before = body.innerHTML;
    body.innerHTML = text;
    record({ kind: 'body', key: project.current.path, before, after: body.innerHTML });
    canvas.setBody(body.innerHTML);
  }
  codeOriginal = text;
  toast('反映しました');
}

// ---------- images ----------

let pickCallback = null;

function renderImages() {
  const images = [...project.files].filter(isImage).sort();
  const use = path => () => { $('imageDialog').close(); pickCallback?.(path); };
  $('imageList').replaceChildren(images.length
    ? group('フォルダー内の画像', images.map(path => row({
      lead: h('img', { class: 'thumb', src: canvas.fileUrl(path), alt: '', loading: 'lazy' }),
      title: basename(path),
      detail: path,
      actions: [action('使う', use(path))],
    })))
    : note('このフォルダーには画像がありません。'));
}

function pickImage(callback) {
  pickCallback = callback;
  renderImages();
  $('imageDialog').showModal();
}

async function importImages() {
  try {
    const added = await invoke('import_assets');
    added.forEach(path => project.files.add(path));
    if (added.length) toast(`${added.length}ファイルを assets/ に追加しました`);
    renderImages();
  } catch (error) { toast(errorText(error)); }
}

// ---------- Markdown ----------

function openMarkdown() {
  if (!project.markdown.size) { toast('このフォルダーには Markdown ファイルがありません'); return; }
  $('markdownSummary').textContent = `${project.markdown.size}個の Markdown を HTML ページに変換します。元の .md ファイルはそのまま残り、新しいページは保存したときに書き込まれます。`;
  $('markdownDialog').showModal();
}

$('markdownForm').addEventListener('submit', () => {
  canvas.commit();
  const pages = importMarkdown({ toc: $('markdownToc').checked });
  renderPageSelect();
  if (pages[0]) showPage(pages[0].path);
  toast(`${pages.length}ページを作成しました。Ctrl+S で保存します`);
});

// ---------- sidebar (kari navigation: hover / focus expands, button pins) ----------

function initSidebar() {
  const sidebar = $('sidebar');
  const button = sidebar.querySelector('[data-kari-sidebar-toggle]');
  const set = open => {
    sidebar.dataset.open = String(open);
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', open ? 'メニューを閉じる' : 'メニューを開く');
    button.title = button.getAttribute('aria-label');
  };
  button.addEventListener('click', () => set(sidebar.dataset.open !== 'true'));
  document.addEventListener('pointerdown', event => { if (sidebar.dataset.open === 'true' && !sidebar.contains(event.target)) set(false); });
  sidebar.addEventListener('keydown', event => { if (event.key === 'Escape') { set(false); button.focus(); } });
  sidebar.addEventListener('click', event => { if (event.target.closest('[data-cmd]')) set(false); });
}

// ---------- keyboard ----------

function onKey(event) {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (event.key === 'F5' || (mod && key === 'r')) { event.preventDefault(); return; } // a reload would drop unsaved edits
  if (mod && key === 's') { event.preventDefault(); doSave(); return; }
  if (mod && key === 'o') { event.preventDefault(); openFolder(); return; }
  const target = event.target;
  if (target?.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || '')) {
    if (event.key === 'Escape' && target.isContentEditable) { event.preventDefault(); target.blur(); }
    return;
  }
  if (!project.current || document.querySelector('dialog[open]')) return;
  if (mod && key === 'z') { event.preventDefault(); if (event.shiftKey) doRedo(); else doUndo(); }
  else if (mod && key === 'y') { event.preventDefault(); doRedo(); }
  else if (mod && key === 'd') { event.preventDefault(); canvas.duplicate(); }
  else if (event.key === 'Delete') { event.preventDefault(); canvas.remove(); }
  else if (event.altKey && event.key === 'ArrowUp') { event.preventDefault(); canvas.selectParent(); }
  else if ((event.key === 'Enter' || event.key === 'F2') && canvas.startEditing()) event.preventDefault();
}

// ---------- wiring ----------

const commands = { open: openFolder, save: () => doSave(), check: openCheck, code: openCode, markdown: openMarkdown, backups: openBackups };
document.querySelectorAll('[data-cmd]').forEach(button => button.addEventListener('click', () => commands[button.dataset.cmd]()));
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
$('pageSelect').addEventListener('change', event => showPage(event.target.value));
$('undoBtn').addEventListener('click', doUndo);
$('redoBtn').addEventListener('click', doRedo);
$('deviceBtn').addEventListener('click', () => {
  const mobile = $('canvas').classList.toggle('mobile');
  $('deviceBtn').setAttribute('aria-pressed', String(mobile));
  $('deviceBtn').title = mobile ? 'PC幅で表示' : 'スマホ幅で表示';
  $('deviceBtn').firstElementChild.className = `kari-icon kari-icon--${mobile ? 'monitor' : 'smartphone'}`;
});
$('codeTarget').addEventListener('change', loadCode);
$('applyCode').addEventListener('click', applyCode);
$('importImages').addEventListener('click', importImages);
document.addEventListener('keydown', onKey);
canvas.onKey(onKey);
inspector.init({ pickImage });
initSidebar();
renderRecent();
showChrome();
if (!available) $('startNote').textContent = 'この画面は Canvas HTML Studio アプリの中で開いてください。';
