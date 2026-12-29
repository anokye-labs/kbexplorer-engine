import { describe, expect, it } from 'vitest';
import { collectWithheldPaths } from '../withheld';
import type { RepoData } from '../sources/repo-data';
import { buildManifest } from '../sources/build-manifest';
import { ManifestSource } from '../sources/manifest-source';
import { loadKnowledgeBase } from '../loader';
import { DEFAULT_CONFIG } from '../default-config';

const restricted = '---\naccess: restricted\n---\nPRIVATE';

function makeData(overrides: Partial<RepoData> = {}): RepoData {
  return {
    repo: 'acme/demo',
    tree: [],
    authoredContent: {},
    nodemapRaw: null,
    structuralFiles: {},
    structuredNodeMapRaw: null,
    contentModel: null,
    readme: null,
    listFiles: async () => [],
    issues: [],
    pullRequests: [],
    commits: [],
    branches: [],
    repoMetadata: null,
    releases: [],
    ...overrides,
  };
}

describe('withheld inventory: extension versus merge awareness', () => {
  it('preserves a direct txt in buildManifest and withholds a restricted merged txt end to end', async () => {
    const data = makeData({
      authoredContent: { 'docs/direct.txt': '# Direct text\n' },
      nodemapRaw: 'nodes:\n  - id: merged\n    files: [docs/secret.txt]',
      nodemapFiles: { 'docs/secret.txt': restricted },
      tree: [
        { path: 'docs/direct.txt', type: 'blob' },
        { path: 'docs/secret.txt', type: 'blob' },
      ],
    });
    const source = {
      id: 'test',
      name: 'test',
      possibleAffordances: ['read'],
      retrieve: async () => [],
      get: async () => undefined,
      getRepoData: async () => data,
    };
    const manifest = await buildManifest(source);

    expect(manifest.authoredContent['docs/direct.txt']).toBe('# Direct text\n');
    expect(manifest.nodemapFiles?.['docs/secret.txt']).toBeUndefined();
    expect(JSON.stringify(manifest)).not.toContain('PRIVATE');

    const { graph } = await loadKnowledgeBase(
      new ManifestSource(manifest, DEFAULT_CONFIG),
      DEFAULT_CONFIG,
    );
    expect(JSON.stringify(graph)).not.toContain('PRIVATE');
    expect(JSON.stringify(graph)).toContain('Direct text');
  });

  it('protects restricted merge members regardless of extension but leaves direct txt entries extension-based', () => {
    const data = makeData({
      nodemapRaw: `nodes:
  - id: direct
    file: docs/direct.txt
  - id: merged
    files: [docs/merged.txt]
`,
      nodemapFiles: {
        'docs/direct.txt': restricted,
        'docs/merged.txt': restricted,
      },
    });

    const withheld = collectWithheldPaths(data);
    expect(withheld.has('docs/merged.txt')).toBe(true);
    expect(withheld.has('docs/direct.txt')).toBe(false);
  });

  it('retains a restricted-looking direct source file in a manifest and loaded graph', async () => {
    const data = makeData({
      nodemapRaw: 'nodes:\n  - id: source\n    file: src/config.txt',
      nodemapFiles: { 'src/config.txt': restricted },
      tree: [{ path: 'src/config.txt', type: 'blob' }],
    });
    const source = {
      id: 'test',
      name: 'test',
      possibleAffordances: ['read'],
      retrieve: async () => [],
      get: async () => undefined,
      getRepoData: async () => data,
    };
    const manifest = await buildManifest(source);
    expect(manifest.nodemapFiles?.['src/config.txt']).toBe(restricted);
    const { graph } = await loadKnowledgeBase(new ManifestSource(manifest, DEFAULT_CONFIG), DEFAULT_CONFIG);
    expect(JSON.stringify(graph)).toContain('PRIVATE');
  });

  it('always inventories directly authored arbitrary extensions and both mapping aliases', () => {
    const data = makeData({
      authoredContent: { 'src/secret.txt': restricted },
      tree: [{ path: 'packages/app/src/secret.txt', type: 'blob' }],
      nodemapRaw: 'nodes: []',
    });
    const toPhysical = (path: string) =>
      path.startsWith('packages/app/') ? path : `packages/app/${path}`;
    const toLogical = (path: string) =>
      path.startsWith('packages/app/') ? path.slice('packages/app/'.length) : path;

    const withheld = collectWithheldPaths(data, { toPhysical, toLogical });
    expect(withheld.has('src/secret.txt')).toBe(true);
    expect(withheld.has('packages/app/src/secret.txt')).toBe(true);
  });

  it('inventories a merge even when the same path has another direct entry', () => {
    const data = makeData({
      nodemapRaw: `nodes:
  - id: direct
    file: docs/secret.txt
  - id: merged
    files: [docs/secret.txt]
`,
      nodemapFiles: {
        'docs//secret.txt': restricted,
      },
    });

    expect(collectWithheldPaths(data).has('docs/secret.txt')).toBe(true);
  });
});
