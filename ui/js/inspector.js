// Right-hand property panel. Values are read from the computed style of the
// selection and written back as inline styles / attributes.
import * as canvas from './canvas.js';
import { project } from './project.js';
import { relative } from './paths.js';

const panel = document.getElementById('inspector');
const form = document.getElementById('inspectorForm');
const empty = document.getElementById('inspectorEmpty');
const tagLabel = document.getElementById('selectedTag');
const headingLevel = document.getElementById('headingLevel');
const cssFields = [...panel.querySelectorAll('[data-css]')];
const attrFields = [...panel.querySelectorAll('[data-attr]')];

const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

function toHex(value) {
  const parts = String(value).match(/[\d.]+/g);
  if (!parts || (parts.length > 3 && Number(parts[3]) === 0)) return '#ffffff';
  return `#${parts.slice(0, 3).map(n => Math.min(255, Math.round(Number(n))).toString(16).padStart(2, '0')).join('')}`;
}

function readCss(style, input) {
  const property = input.dataset.css;
  const raw = style.getPropertyValue(property).trim();
  if (input.type === 'color') return toHex(raw);
  if (input.type === 'number') {
    if (property === 'line-height') return raw === 'normal' ? '' : round(parseFloat(raw) / parseFloat(style.fontSize), 2);
    if (raw === 'normal') return 0;
    const number = parseFloat(raw);
    return Number.isFinite(number) ? round(number) : '';
  }
  return [...input.options].some(option => option.value === raw) ? raw : '';
}

function kindOf(element) {
  if (!element) return [];
  const tag = element.tagName;
  if (/^H[1-6]$/.test(tag)) return ['heading', 'text'];
  if (tag === 'A') return ['link', 'text'];
  if (tag === 'IMG') return ['image'];
  return ['text'];
}

export function show(element) {
  empty.hidden = Boolean(element);
  form.hidden = !element;
  if (!element) return;
  const kinds = kindOf(element);
  panel.querySelectorAll('[data-only]').forEach(node => { node.hidden = !kinds.includes(node.dataset.only); });
  tagLabel.textContent = element.tagName.toLowerCase();
  const style = element.ownerDocument.defaultView.getComputedStyle(element);
  cssFields.forEach(input => { input.value = readCss(style, input); });
  attrFields.forEach(input => { input.value = element.getAttribute(input.dataset.attr) ?? ''; });
  if (kinds.includes('heading')) headingLevel.value = element.tagName.toLowerCase();
}

export function init({ pickImage }) {
  cssFields.forEach(input => {
    input.addEventListener('input', () => {
      canvas.setStyle(input.dataset.css, input.value === '' ? '' : `${input.value}${input.dataset.unit || ''}`);
    });
    input.addEventListener('change', () => canvas.commit());
  });
  attrFields.forEach(input => {
    input.addEventListener('input', () => canvas.setAttribute(input.dataset.attr, input.value));
    input.addEventListener('change', () => canvas.commit());
  });
  headingLevel.addEventListener('change', () => canvas.retag(headingLevel.value));

  const ops = {
    parent: canvas.selectParent,
    up: () => canvas.move(-1),
    down: () => canvas.move(1),
    duplicate: canvas.duplicate,
    remove: canvas.remove,
    clear: canvas.clearStyles,
    edit: () => canvas.startEditing(),
  };
  panel.querySelectorAll('[data-op]').forEach(button => button.addEventListener('click', () => ops[button.dataset.op]()));

  const setSource = path => {
    canvas.setAttribute('src', relative(project.current.path, path));
    canvas.commit();
    show(canvas.getSelected());
  };
  document.getElementById('pickImage').addEventListener('click', () => pickImage(setSource));

  const inserts = {
    h2: element => { element.textContent = '見出し'; },
    p: element => { element.textContent = 'テキスト'; },
  };
  panel.querySelectorAll('[data-insert]').forEach(button => button.addEventListener('click', () => {
    const tag = button.dataset.insert;
    if (tag === 'img') {
      pickImage(path => canvas.insert('img', element => {
        element.setAttribute('src', relative(project.current.path, path));
        element.setAttribute('alt', '');
      }));
    } else canvas.insert(tag, inserts[tag]);
  }));

  canvas.onSelect(show);
}
