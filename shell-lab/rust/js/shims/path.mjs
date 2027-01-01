// esbuild alias for 'node:path' inside deno-boot bundle: forward-slashes POSIX-like helpers
export const sep = '/';
export const delimiter = ':';

export function normalize(p) {
  let s = String(p).replace(/\\/g, '/');
  let prefix = '';
  const dm = /^[A-Za-z]:/.exec(s);
  if (dm) {
    prefix = dm[0];
    s = s.slice(2);
  }
  const abs = s.startsWith('/');
  const out = [];
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length) out.pop();
      continue;
    }
    out.push(part);
  }
  let r = prefix + (abs ? '/' : '') + out.join('/');
  if (!r) r = '.';
  return r;
}

export function join(...parts) {
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === undefined || p === null || p === '') continue;
    const s = String(p);
    if (/^[A-Za-z]:/.test(s) || s.startsWith('/') || s.startsWith('\\')) out = s;
    else if (!out) out = s;
    else out = out + '/' + s;
  }
  return normalize(out);
}

export function resolve(...parts) {
  let acc = '';
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p === undefined || p === null || p === '') continue;
    const s = String(p);
    acc = acc ? s + '/' + acc : s;
    if (/^[A-Za-z]:/.test(s) || s.startsWith('/') || s.startsWith('\\')) {
      return normalize(acc);
    }
  }
  const cwd = (globalThis.denoHost && globalThis.denoHost.cwd) || '';
  return normalize(cwd + '/' + acc);
}

export function dirname(p) {
  const n = normalize(p);
  const i = n.lastIndexOf('/');
  if (i < 0) return '.';
  if (i === 0) return '/';
  const r = n.substring(0, i);
  if (/^[A-Za-z]:$/.test(r)) return r + '/';
  return r;
}
