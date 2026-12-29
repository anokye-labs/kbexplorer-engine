import { describe, expect, it } from 'vitest';
import { buildManifest } from '../sources/build-manifest';
import type { RepoData, RepoSource } from '../sources/repo-data';

const secret = `---
access: restricted
---
AUTHORED-TEXT-FROM-ARBITRARY-EXTENSION`;

function sourceWithAuthoredEntry(path: string, raw: string): RepoSource {
  const data: RepoData = {
    repo: 'acme/demo',
    tree: [{ path, type: 'blob' }],
    authoredContent: { [path]: raw },
    nodemapRaw: null,
    listFiles: async () => [],
    issues: [],
    pullRequests: [],
    commits: [],
    branches: [],
    repoMetadata: null,
    releases: [],
    structuralFiles: {},
    structuredNodeMapRaw: null,
    contentModel: null,
    readme: null,
  };
  return {
    id: 'test',
    name: 'test',
    possibleAffordances: ['read'],
    async retrieve() { return []; },
    async get() { return undefined; },
    async getRepoData() { return data; },
  };
}

describe('withheld authored-content inventory', () => {
  it('protects access labels in nodemap-merged entries without Markdown extensions', async () => {
    const source = sourceWithAuthoredEntry('content/open.md', '# Public');
    const data = await source.getRepoData();
    data.nodemapRaw = 'nodes:\n  - id: merged\n    files: [docs/secret.txt]';
    data.nodemapFiles = { 'docs/secret.txt': secret };
    data.tree = [{ path: 'docs/secret.txt', type: 'blob' }];
    const manifest = await buildManifest(source, { generatedAt: 'fixed' });
    expect(manifest.nodemapFiles?.['docs/secret.txt']).toBeUndefined();
    expect(JSON.stringify(manifest)).not.toContain('AUTHORED-TEXT-FROM-ARBITRARY-EXTENSION');
  });

  it('protects access labels in authored entries regardless of filename extension', async () => {
    const manifest = await buildManifest(
      sourceWithAuthoredEntry('content/secret.txt', secret),
      { generatedAt: 'fixed' },
    );

    expect(manifest.authoredContent).not.toHaveProperty('content/secret.txt');
    expect(manifest.tree).not.toContainEqual({ path: 'content/secret.txt', type: 'blob' });
    expect(JSON.stringify(manifest)).not.toContain('AUTHORED-TEXT-FROM-ARBITRARY-EXTENSION');
  });
});
