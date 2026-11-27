// Relative-path helpers. All project paths are `/`-separated and relative to the folder root.

export function normalize(path) {
  const out = [];
  for (const part of String(path || '').replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return out.join('/');
}

export function dirname(path) {
  const parts = normalize(path).split('/');
  parts.pop();
  return parts.join('/');
}

export const basename = path => normalize(path).split('/').pop();

/** Resolves a reference found in `baseFile`. Returns null for external URLs, anchors and data URLs. */
export function resolve(baseFile, reference) {
  const ref = String(reference || '').trim();
  if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return null;
  let clean = ref.split(/[?#]/)[0];
  if (!clean) return null;
  try { clean = decodeURI(clean); } catch { /* keep as written */ }
  const joined = clean.startsWith('/') ? clean : `${dirname(baseFile)}/${clean}`;
  return normalize(clean.endsWith('/') ? `${joined}index.html` : joined);
}

export function relative(fromFile, toFile) {
  const from = dirname(fromFile).split('/').filter(Boolean);
  const to = normalize(toFile).split('/');
  while (from.length && to.length > 1 && from[0] === to[0]) { from.shift(); to.shift(); }
  return [...from.map(() => '..'), ...to].join('/');
}

/** Keeps the `?query#hash` part of a reference when it is re-pointed. */
export const suffixOf = reference => String(reference || '').match(/[?#].*$/)?.[0] || '';

export const encodePath = path => path.split('/').map(encodeURIComponent).join('/');

export const isImage = path => /\.(?:png|jpe?g|gif|webp|avif|svg|ico)$/i.test(path);
export const isPage = path => /\.html?$/i.test(path);
