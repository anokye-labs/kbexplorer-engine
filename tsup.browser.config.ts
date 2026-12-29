import { resolve } from 'node:path';
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    browser: 'src/browser.ts',
    'index.browser': 'src/index.ts',
  },
  format: ['esm', 'cjs'],
  platform: 'browser',
  removeNodeProtocol: false,
  // Keeps the lazy store/plugin imports (and sql.js) out of consumers' initial chunk.
  splitting: true,
  dts: true,
  noExternal: ['@anokye-labs/kbexplorer-provider-rich-markdown', 'node:path', 'node:crypto'],
  esbuildPlugins: [{
    name: 'browser-runtime',
    setup(build) {
      build.onResolve({ filter: /^\.\/plugin-import-base$/ }, () => ({
        path: resolve('src/browser-plugin-import-base.ts'),
      }));
      build.onResolve({ filter: /^\.\/node-wasm$/ }, () => ({
        path: 'node-wasm',
        namespace: 'browser-runtime',
      }));
      build.onLoad({ filter: /.*/, namespace: 'browser-runtime' }, () => ({
        contents: `export function nodeLocateFile() { throw new Error('Node WASM resolution is unavailable in the browser'); }`,
        loader: 'js',
      }));
      build.onResolve({ filter: /^node:(path|crypto)$/ }, args => {
        if (!args.importer.includes('kbexplorer-provider-rich-markdown')) return;
        return { path: resolve(`src/providers/rich-markdown/shims/${args.path.slice(5)}.ts`) };
      });
    },
  }],
});
