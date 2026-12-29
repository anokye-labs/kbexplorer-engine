import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EngineEnv, ResolutionPreset } from '../src/browser';
import { DEFAULT_CONFIG, loadKnowledgeBase } from '../src/index';
import { resolveImportBaseUrl } from '../src/browser-plugin-import-base';

describe('browser entrypoint', () => {
  let server: Server;
  let apiBase: string;
  const requests: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? '';
      requests.push(path);
      res.setHeader('content-type', 'application/json');
      if (path.includes('/git/trees/')) {
        res.end(JSON.stringify({ tree: [{ path: 'content/page.md', type: 'blob', sha: 'abc' }] }));
      } else if (path.includes('/contents/content/page.md')) {
        const markdown = '---\nid: twin-page\ntitle: Twin page\ndisplay: rich-markdown\n---\n# Twin page\n\n```mermaid\nA --> B\n```';
        res.end(JSON.stringify({ content: Buffer.from(markdown).toString('base64') }));
      } else if (path.includes('/contents/')) {
        res.statusCode = 404;
        res.end('{}');
      } else if (path.includes('/languages')) {
        res.end('{}');
      } else if (/\/repos\/owner\/repo(?:\?|$)/.test(path)) {
        res.end('{}');
      } else {
        res.end('[]');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP server');
    apiBase = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    server.close();
    await once(server, 'close');
  });

  it('passes the supplied environment to the config-first default source', async () => {
    const config = { ...DEFAULT_CONFIG, source: { owner: 'owner', repo: 'repo', branch: 'main', path: 'content' } };
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (!String(input).startsWith(`${apiBase}/`)) throw new Error('Unexpected API base');
      return realFetch(input, init);
    });
    try {
      const graph = await loadKnowledgeBase(config, { env: { VITE_GH_API_BASE: apiBase } });
      expect(JSON.stringify(graph)).toContain('Twin page');
      expect(requests.some(path => path.includes('/contents/content/page.md'))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('resolves browser provider bases as absolute URLs', () => {
    expect(resolveImportBaseUrl('https://example.com/plugins/').href).toBe('https://example.com/plugins/');
    expect(resolveImportBaseUrl(new URL('https://example.com/plugins/')).href).toBe('https://example.com/plugins/');
    expect(() => resolveImportBaseUrl('./plugins/')).toThrow();
  });

  it('bundles the published browser entry and loads from a controlled API', async () => {
    execFileSync(
      process.platform === 'win32' ? 'cmd.exe' : 'npm',
      process.platform === 'win32' ? ['/d', '/s', '/c', 'npm run build'] : ['run', 'build'],
      { stdio: 'pipe' },
    );
    const result = await build({
      stdin: {
        contents: `import * as engine from '@anokye-labs/kbexplorer-engine/browser'; globalThis.engine = engine;`,
        resolveDir: process.cwd(),
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      write: false,
      metafile: true,
    });
    expect(Object.keys(result.metafile.inputs).some(path => path.includes('filesystem-source'))).toBe(false);
    expect(result.outputFiles[0]!.text).not.toContain('class FileSystemSource');
    await build({
      stdin: {
        contents: `const engine = require('@anokye-labs/kbexplorer-engine/browser'); console.log(engine.loadKnowledgeBase);`,
        resolveDir: process.cwd(),
      },
      bundle: true,
      platform: 'browser',
      write: false,
    });
    const context = { fetch, URL, TextEncoder, TextDecoder, atob, console, setTimeout, clearTimeout };
    runInNewContext(result.outputFiles[0]!.text, context);
    const engine = (context as typeof context & {
      engine: typeof import('../src/browser');
    }).engine;
    const config = { ...engine.DEFAULT_CONFIG, source: { owner: 'owner', repo: 'repo', branch: 'main', path: 'content' } };
    const env: EngineEnv = { VITE_GH_API_BASE: apiBase };
    const preset: ResolutionPreset = 'standard';
    const graphFromDefault = await engine.loadKnowledgeBase(config, { env });
    const source = new engine.GitHubApiSource(config.source, preset, env);
    const { graph } = await engine.loadKnowledgeBase(source, config);
    expect(JSON.stringify(graph)).toContain('Twin page');
    expect(JSON.stringify(graph)).toContain('"kind":"mermaid"');
    expect(JSON.stringify(graph)).toBe(JSON.stringify(graphFromDefault));

    requests.length = 0;
    await new engine.GitHubApiSource(config.source, 'summary', { VITE_GH_API_BASE: apiBase }).getRepoData();
    expect(requests.some(path => path.includes('/git/trees/'))).toBe(false);
    expect(requests.some(path => path.includes('/commits'))).toBe(false);
    requests.length = 0;
    await new engine.GitHubApiSource(config.source, 'full', { VITE_GH_API_BASE: apiBase }).getRepoData();
    expect(requests.some(path => path.includes('/git/trees/'))).toBe(true);
    expect(requests.some(path => path.includes('/commits'))).toBe(true);
  }, 60_000);
});
