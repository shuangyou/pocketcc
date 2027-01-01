// esbuild alias for 'node:fs' inside deno-boot bundle -> Rust host ops
export function readFileSync(path, enc) {
  const buf = globalThis.denoHost.readFile(String(path));
  if (enc === 'utf8' || enc === 'utf-8') return buf ? buf.toString('utf8') : '';
  return buf;
}
export function existsSync(path) {
  return !!globalThis.denoHost.exists(String(path));
}
export function writeFileSync(path, data, opts) {
  return !!globalThis.denoHost.writeFile(String(path), data);
}
export function mkdirSync(path, opts) {
  return !!globalThis.denoHost.mkdir(String(path));
}
export function readdirSync(path) {
  return [];
}
export function statSync(path) {
  const ex = !!globalThis.denoHost.exists(String(path));
  return ex ? { exists: true, isDirectory: () => false, size: 0 } : null;
}
