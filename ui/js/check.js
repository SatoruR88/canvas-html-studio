// Project check: broken links / file references and images without alt text.
import { basename, isImage, isPage, relative, resolve, suffixOf } from './paths.js';
import { docOf, parseDoc, project, record, serialize } from './project.js';

const ATTRIBUTES = ['src', 'href', 'poster'];
const SKIP = new Set(['BASE', 'FORM']);

function exists(path) {
  return project.files.has(path);
}

/**
 * issue: { page, index, attribute, reference, target, tag, kind }
 *   index  position in doc.querySelectorAll('*'), used to repair the element later
 *   kind   'page' | 'image' | 'file'
 */
export function findIssues() {
  const broken = [];
  const noAlt = [];
  for (const page of project.pages) {
    const doc = page.doc || parseDoc(page.text);
    [...doc.querySelectorAll('*')].forEach((element, index) => {
      if (SKIP.has(element.tagName)) return;
      const tag = element.tagName.toLowerCase();
      for (const attribute of ATTRIBUTES) {
        const reference = element.getAttribute(attribute);
        const target = reference && resolve(page.path, reference);
        if (!target || exists(target)) continue;
        if (tag === 'link' && !/stylesheet|icon/i.test(element.getAttribute('rel') || '')) continue;
        const kind = tag === 'a' ? 'page' : tag === 'img' || attribute === 'poster' ? 'image' : 'file';
        broken.push({ page: page.path, index, attribute, reference, target, tag, kind });
      }
      const srcset = element.getAttribute('srcset');
      if (srcset) for (const candidate of srcset.split(',')) {
        const reference = candidate.trim().split(/\s+/)[0];
        const target = resolve(page.path, reference);
        if (target && !exists(target)) broken.push({ page: page.path, index, attribute: 'srcset', reference, target, tag, kind: 'image' });
      }
      if (tag === 'img' && !element.hasAttribute('alt')) {
        noAlt.push({ page: page.path, reference: element.getAttribute('src') || '(src なし)' });
      }
    });
  }
  for (const [path, style] of project.styles) {
    for (const match of style.text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
      const target = resolve(path, match[2].trim());
      if (target && !exists(target)) broken.push({ page: path, reference: match[2].trim(), target, tag: 'css', kind: 'css' });
    }
  }
  return { broken, noAlt };
}

/** Replacement candidates, best guess (same file name, any case) first. */
export function candidates(issue) {
  const files = [...project.files];
  const pool = issue.kind === 'page' ? files.filter(isPage).concat(files.filter(path => !isPage(path)))
    : issue.kind === 'image' ? files.filter(isImage)
    : files;
  const wanted = basename(issue.target).toLowerCase();
  return [...pool.filter(path => basename(path).toLowerCase() === wanted), ...pool.filter(path => basename(path).toLowerCase() !== wanted)];
}

/** Re-points one reference. Returns true when the page changed. */
export function repair(issue, path) {
  const page = project.pages.find(item => item.path === issue.page);
  if (!page || !path || issue.index === undefined) return false;
  const doc = docOf(page);
  const element = doc.querySelectorAll('*')[issue.index];
  if (!element) return false;
  const before = serialize(doc);
  const replacement = relative(page.path, path) + suffixOf(issue.reference);
  if (issue.attribute === 'srcset') {
    element.setAttribute('srcset', element.getAttribute('srcset').split(',').map(part => {
      const [reference, ...rest] = part.trim().split(/\s+/);
      return reference === issue.reference ? [replacement, ...rest].join(' ') : part.trim();
    }).join(', '));
  } else element.setAttribute(issue.attribute, replacement);
  const after = serialize(doc);
  if (after === before) return false;
  record({ kind: 'doc', key: page.path, before, after });
  return true;
}
