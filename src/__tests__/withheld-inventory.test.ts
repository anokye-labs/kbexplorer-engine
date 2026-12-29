import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../default-config';
import { AuthoredProvider } from '../providers/authored-provider';
import { registerProviders } from '../loader';
import { ProviderRegistry } from '../providers';
import { FileSystemSource } from '../sources/filesystem-source';
import { ManifestSource } from '../sources/manifest-source';
import { buildManifest } from '../sources/build-manifest';
import type { RepoData, RepoSource } from '../sources/repo-data';

const secret = 'WITHHELD-INVENTORY-SECRET';
const withheldMarkdown = `---
access: restricted
---
${secret}
`;

function makeData(overrides: Partial<RepoData> = {}): RepoData {
  return {
    repo: 'acme/demo',
    tree: [{ path: 'docs/secret.md', type: 'blob' }],
    authoredContent: {},
    nodemapRaw: 'nodes: []',
    nodemapFiles: { './docs/secret.md': withheldMarkdown },
    nodemapDirs: {
      docs: [
        { path: 'docs//secret.md', type: 'blob' },
        { path: 'docs/open.md', type: 'blob' },
      ],
    },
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
    ...overrides,
  };
}

function sourceFor(data: RepoData): RepoSource {
  return {
    id: 'test',
    name: 'test',
    possibleAffordances: ['read'],
    async retrieve() { return []; },
    async get() { return undefined; },
    async getRepoData() { return data; },
  };
}

describe('withheld paths across repository inventories', () => {
  it('removes known withheld paths from direct file-tree provider input', async () => {
    const data = makeData({
      authoredContent: { './docs/secret.md': withheldMarkdown },
    });
    const registry = new ProviderRegistry();
    registerProviders(registry, data);

    const files = await registry.get('files')!.resolve(DEFAULT_CONFIG, []);
    expect(files.nodes.map(node => node.rawContent).join('\n')).not.toContain('docs/secret.md');
  });

  it('filters tree paths through physical spellings after path mapping', async () => {
    const data = makeData({
      tree: [{ path: 'docs/secret.md', type: 'blob' }],
      authoredContent: { 'physical/docs/secret.md': withheldMarkdown },
    });
    const registry = new ProviderRegistry();
    registerProviders(registry, data, {
      toPhysicalPath: path => `physical/${path}`,
    });

    const files = await registry.get('files')!.resolve(DEFAULT_CONFIG, []);
    expect(files.nodes.map(node => node.rawContent).join('\n')).not.toContain('docs/secret.md');
  });

  it('lets a withheld canonical alias win over a public authored duplicate', async () => {
    const data = makeData({
      tree: [],
      authoredContent: {
        './docs/secret.md': withheldMarkdown,
        'docs/secret.md': '# Public duplicate\n',
      },
    });
    const registry = new ProviderRegistry();
    registerProviders(registry, data);

    const authored = await registry.get('authored')!.resolve(DEFAULT_CONFIG, []);
    expect(authored.nodes).toEqual([]);
  });

  it('filters nodemap directory entries by canonical path before rendering', async () => {
    const provider = new AuthoredProvider(
      {},
      'nodes:\n  - id: docs\n    directory: docs',
      { 'docs/secret.md': withheldMarkdown },
      {
        docs: [
          { path: 'docs//secret.md', type: 'blob' },
          { path: 'docs/open.md', type: 'blob' },
        ],
      },
    );

    const { nodes } = await provider.resolve(DEFAULT_CONFIG, []);
    expect(nodes[0]!.rawContent).not.toContain('secret.md');
    expect(nodes[0]!.rawContent).toContain('open.md');
  });

  it('filters canonical aliases from manifests and content-model companion paths', async () => {
    const data = makeData({
      tree: [
        { path: 'docs/secret.md', type: 'blob' },
        { path: 'content-model/entities/secret.md', type: 'blob' },
      ],
      contentModel: {
        root: 'content-model',
        files: {
          'entities/./secret.md': withheldMarkdown,
          'entities/open.md': '# Public\n',
        },
      },
    });
    const manifest = await buildManifest(sourceFor(data), { generatedAt: 'fixed' });

    expect(manifest.tree.map(item => item.path)).toEqual([]);
    expect(manifest.nodemapDirs?.docs?.map(item => item.path)).toEqual(['docs/open.md']);
    expect(manifest.contentModel?.files).toEqual({ 'entities/open.md': '# Public\n' });
    expect(JSON.stringify(manifest)).not.toContain(secret);
    expect(JSON.stringify(manifest)).not.toContain('secret.md');
  });

  it('passes document-map withholding to nodemap directory listings', async () => {
    const data = makeData({
      nodemapRaw: 'nodes:\n  - id: private-docs\n    directory: .github',
      nodemapDirs: {
        '.github': [{ path: '.github//secret.md', type: 'blob' }],
      },
      structuralFiles: { '.github/secret.md': withheldMarkdown },
    });
    const registry = new ProviderRegistry();
    registerProviders(registry, data);

    const authored = await registry.get('authored')!.resolve(DEFAULT_CONFIG, []);
    expect(authored.nodes[0]!.rawContent).not.toContain('secret.md');
  });

  it('discovers withheld Markdown listed only by a nodemap directory', async () => {
    const source = new FileSystemSource('/unused', {
      tree: [
        { path: 'nodemap.yaml', type: 'blob' },
        { path: 'docs/secret.md', type: 'blob' },
      ],
      readFile: async path => path === 'nodemap.yaml'
        ? 'nodes:\n  - id: docs\n    directory: docs\n'
        : path === 'docs/secret.md'
          ? withheldMarkdown
          : null,
      listDir: async dir => dir === 'docs'
        ? [{ path: 'docs/secret.md', type: 'blob' }]
        : [],
    });
    const data = await source.getRepoData();
    const manifest = await buildManifest(source, { generatedAt: 'fixed', includeWithheld: true });
    const publicManifest = await buildManifest(source, { generatedAt: 'fixed' });

    expect(data.nodemapFiles?.['docs/secret.md']).toContain(secret);
    expect(manifest.tree).toHaveLength(2);
    expect(manifest.nodemapDirs?.docs).toEqual([{ path: 'docs/secret.md', type: 'blob' }]);
    expect(JSON.stringify(manifest)).toContain(secret);
    expect(publicManifest.tree).toEqual([{ path: 'nodemap.yaml', type: 'blob' }]);
    expect(publicManifest.nodemapDirs?.docs).toEqual([]);
    expect(JSON.stringify(publicManifest)).not.toContain('secret.md');

    const roundTrip = new ManifestSource(manifest, DEFAULT_CONFIG);
    const roundTripData = await roundTrip.getRepoData();
    const registry = new ProviderRegistry();
    registerProviders(registry, roundTripData);
    const authored = await registry.get('authored')!.resolve(DEFAULT_CONFIG, []);
    expect(authored.nodes[0]!.rawContent).not.toContain('secret.md');
  });

  it('checks .mmd directory entries and fails closed on unreadable ones', async () => {
    const source = new FileSystemSource('/unused', {
      tree: [
        { path: 'nodemap.yaml', type: 'blob' },
        { path: 'docs/secret.mmd', type: 'blob' },
        { path: 'docs/unreadable.mmd', type: 'blob' },
        { path: 'docs/open.mmd', type: 'blob' },
      ],
      readFile: async path => {
        if (path === 'nodemap.yaml') return 'nodes:\n  - id: docs\n    directory: docs\n';
        if (path === 'docs/secret.mmd') return withheldMarkdown;
        if (path === 'docs/open.mmd') return '# Open';
        return null;
      },
      listDir: async () => [
        { path: 'docs/secret.mmd', type: 'blob' },
        { path: 'docs/unreadable.mmd', type: 'blob' },
        { path: 'docs/open.mmd', type: 'blob' },
      ],
    });
    const manifest = await buildManifest(source);
    expect(manifest.nodemapDirs?.docs?.map(item => item.path)).toEqual(['docs/open.mmd']);
    expect(manifest.tree.map(item => item.path)).toEqual(['nodemap.yaml', 'docs/open.mmd']);
  });

  it('does not serialize listed Markdown whose access could not be read', async () => {
    const source = new FileSystemSource('/unused', {
      tree: [
        { path: 'nodemap.yaml', type: 'blob' },
        { path: 'docs/secret.md', type: 'blob' },
      ],
      readFile: async path => path === 'nodemap.yaml'
        ? 'nodes:\n  - id: docs\n    directory: docs\n'
        : null,
      listDir: async dir => dir === 'docs'
        ? [{ path: 'docs/secret.md', type: 'blob' }]
        : [],
    });

    const data = await source.getRepoData();
    const manifest = await buildManifest(source, { generatedAt: 'fixed', includeWithheld: true });
    expect(data.unavailableNodemapPaths).toEqual(['docs/secret.md']);
    expect(manifest.tree).toEqual([{ path: 'nodemap.yaml', type: 'blob' }]);
    expect(manifest.nodemapDirs?.docs).toEqual([]);
    expect(JSON.stringify(manifest)).not.toContain('secret.md');
  });

  it('omits unreadable explicit and globbed Markdown paths from inventories', async () => {
    const source = new FileSystemSource('/unused', {
      tree: [
        { path: 'nodemap.yaml', type: 'blob' },
        { path: 'docs/secret.md', type: 'blob' },
        { path: 'docs/other.md', type: 'blob' },
      ],
      readFile: async path => path === 'nodemap.yaml'
        ? 'nodes:\n  - id: secret\n    file: ./docs/secret.md\n  - id: many\n    glob: "docs/*.md"\n    each: file\n'
        : null,
    });
    const data = await source.getRepoData();
    expect(new Set(data.unavailableNodemapPaths)).toEqual(new Set(['docs/secret.md', 'docs/other.md']));
    const manifest = await buildManifest(source, { includeWithheld: true });
    expect(manifest.tree).toEqual([{ path: 'nodemap.yaml', type: 'blob' }]);
  });

  it('omits withheld content-model companion nodes in direct loads', async () => {
    const data = makeData({
      tree: [{ path: 'docs/secret.md', type: 'blob' }],
      contentModel: {
        root: 'content-model',
        files: { './entities/secret.md': withheldMarkdown },
      },
    });
    const registry = new ProviderRegistry();
    registerProviders(registry, data);

    const contentModel = await registry.get('content-model')!.resolve(DEFAULT_CONFIG, []);
    expect(JSON.stringify(contentModel)).not.toContain(secret);
  });
});
