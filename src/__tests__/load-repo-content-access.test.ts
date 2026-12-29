import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRepoContent } from '../parser';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('loadRepoContent tree visibility', () => {
  it('omits restricted and unreadable Markdown paths from file and directory nodes', async () => {
    const files: Record<string, string | null> = {
      'docs/secret.md': '---\naccess: restricted\n---\nsecret',
      'docs/open.md': '---\naccess: public\n---\nopen',
      'docs/missing.md': null,
      'docs/large.md': '',
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const json = (body: unknown) => new Response(JSON.stringify(body));
      if (url.pathname.includes('/git/trees/')) {
        return json({ tree: Object.keys(files).map(path => ({ path, type: 'blob', size: 10 })) });
      }
      const path = url.pathname.split('/contents/')[1];
      const raw = path === undefined ? null : files[decodeURIComponent(path)];
      return typeof raw === 'string'
        ? json({ content: Buffer.from(raw).toString('base64') })
        : new Response('', { status: 404 });
    }));

    const nodes = await loadRepoContent({ owner: 'acme', repo: 'demo' });
    const output = JSON.stringify(nodes);
    expect(output).toContain('docs/open.md');
    expect(output).not.toContain('docs/secret.md');
    expect(output).not.toContain('docs/missing.md');
    expect(output).not.toContain('docs/large.md');
  });
});
