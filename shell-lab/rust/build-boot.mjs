// Build the deno-boot bundle for the Rust deno_core host (esbuild IIFE).
// Usage: node rust/build-boot.mjs
import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIMS = resolve(HERE, 'js', 'shims');

const aliasPlugin = {
  name: 'deno-boot-shims',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      if (args.path === 'node:fs') return { path: resolve(SHIMS, 'fs.mjs') };
      if (args.path === 'node:path') return { path: resolve(SHIMS, 'path.mjs') };
      return null;
    });
  },
};

await build({
  entryPoints: [resolve(HERE, 'js', 'deno-boot.mjs')],
  bundle: true,
  format: 'iife',
  target: ['chrome110'],
  outfile: resolve(HERE, 'build', 'deno-boot.js'),
  plugins: [aliasPlugin],
  logLevel: 'info',
});
console.log('[build-boot] wrote rust/build/deno-boot.js');
