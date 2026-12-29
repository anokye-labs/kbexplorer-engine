import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_CONFIG } from '../default-config';
import { AuthoredProvider } from '../providers/authored-provider';
import { loadKnowledgeBase, registerProviders } from '../loader';
import { ProviderRegistry, type GraphProvider } from '../providers';
import { ContentModelProvider } from '../providers/content-model-provider';
import { StructuralProvider } from '../providers/structural-provider';
import { collectNodemapData, loadNodeMap } from '../nodemap';
import { orchestrate, orchestrateWithTransforms } from '../orchestrator';
import { orchestrateWithProviderResultStore } from '../store/store-orchestrator';
import { MemorySqliteByteStore } from '../store/sqlite-runtime';
import { loadFixtureSource } from '../content-model/__tests__/fixtures';
import { loadRepoContent } from '../parser';
import { GitHubApiSource } from '../sources/github-api-source';
import { FileSystemSource } from '../sources/filesystem-source';
import { ManifestSource } from '../sources/manifest-source';
import { buildManifest } from '../sources/build-manifest';
import type { RepoData, RepoSource } from '../sources/repo-data';
import type { KBNode } from '@anokye-labs/kbexplorer-core';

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

  it('clears unavailable theme content even in an opt-in manifest', async () => {
    const data = makeData({
      themeFilePath: './docs/theme.md',
      themeFileRaw: 'UNAVAILABLE-THEME-RAW',
      unavailableNodemapPaths: ['docs//theme.md'],
    });

    for (const includeWithheld of [false, true]) {
      const manifest = await buildManifest(sourceFor(data), { includeWithheld });
      expect(manifest.themeFileRaw).toBeUndefined();
      expect(JSON.stringify(manifest)).not.toContain('UNAVAILABLE-THEME-RAW');
    }
  });

  it('preserves inventory-only withholding in opt-in snapshots but never publication snapshots', async () => {
    const data = makeData({
      tree: [
        { path: 'docs/secret.md', type: 'blob' },
        { path: 'docs/open.md', type: 'blob' },
        { path: 'docs/unavailable.md', type: 'blob' },
      ],
      nodemapFiles: {},
      nodemapDirs: {
        docs: [
          { path: 'docs/secret.md', type: 'blob' },
          { path: 'docs/open.md', type: 'blob' },
          { path: 'docs/unavailable.md', type: 'blob' },
        ],
      },
      withheldPaths: ['./docs/secret.md', 'docs/unavailable.md'],
      unavailableNodemapPaths: ['docs//unavailable.md'],
    });
    const input = sourceFor(data);
    const manifest = await buildManifest(input, { includeWithheld: true });
    expect(manifest.withheldPaths).toEqual(['./docs/secret.md']);
    expect(JSON.stringify(manifest)).not.toContain('unavailable.md');

    const roundTrip = new ManifestSource(manifest, DEFAULT_CONFIG);
    const roundTripData = await roundTrip.getRepoData();
    expect(roundTripData.withheldPaths).toEqual(['./docs/secret.md']);
    const registry = new ProviderRegistry();
    registerProviders(registry, roundTripData);
    const files = await registry.get('files')!.resolve(DEFAULT_CONFIG, []);
    const authored = await registry.get('authored')!.resolve(DEFAULT_CONFIG, []);
    expect(JSON.stringify([files, authored])).not.toContain('secret.md');
    expect(JSON.stringify([files, authored])).toContain('open.md');

    for (const source of [input, roundTrip]) {
      const published = await buildManifest(source);
      expect(published.withheldPaths).toBeUndefined();
      expect(JSON.stringify(published)).not.toContain('secret.md');
      expect(JSON.stringify(published)).not.toContain('unavailable.md');
    }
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

const sectioned = `## One\n\n${secret}\n\n## Two\n\nMore.\n`;

function providerOf(...nodes: KBNode[]): ProviderRegistry {
  const provider: GraphProvider = {
    id: 'fixture',
    name: 'fixture',
    dependencies: [],
    async resolve() { return { nodes: structuredClone(nodes), edges: [] }; },
  };
  const registry = new ProviderRegistry();
  registry.register(provider);
  return registry;
}

const restrictedIssue: KBNode = {
  id: 'issue-1', title: 'Issue', cluster: 'withheld-cluster', content: sectioned, rawContent: sectioned,
  connections: [], source: { type: 'issue', number: 1, state: 'open', labels: [] }, access: { classification: 'restricted' },
};

describe('withheld text through direct public entry points', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not synthesize a node from a restricted README', async () => {
    const graph = await orchestrateWithTransforms(providerOf(), DEFAULT_CONFIG, { readme: withheldMarkdown });
    expect(JSON.stringify(graph)).not.toContain(secret);
  });

  it('does not load a restricted README from GitHub', async () => {
    vi.stubGlobal('fetch', githubFetch({ 'README.md': withheldMarkdown }));
    const nodes = await loadRepoContent({ owner: 'acme', repo: 'demo', branch: 'main' });
    expect(JSON.stringify(nodes)).not.toContain(secret);
  });

  it('does not build a structural node from restricted Markdown', async () => {
    const graph = await orchestrate(
      registryWith(new StructuralProvider({ '.github/secret.md': withheldMarkdown })),
      DEFAULT_CONFIG,
    );
    expect(JSON.stringify(graph)).not.toContain(secret);
  });

  it('does not merge a restricted companion into an entity', async () => {
    const model = loadFixtureSource();
    const provider = new ContentModelProvider({
      ...model,
      files: { ...model.files, 'squads/game-assist.md': withheldMarkdown },
    });
    const graph = await orchestrate(registryWith(provider), DEFAULT_CONFIG);
    expect(graph.nodes.length).toBeGreaterThan(0);
    expect(JSON.stringify(graph)).not.toContain(secret);
  });

  it('filters withheld nodes before transforms split them', async () => {
    const graphs = [
      await orchestrateWithTransforms(providerOf(restrictedIssue), DEFAULT_CONFIG, { readme: null }),
      await orchestrateWithProviderResultStore(
        providerOf(restrictedIssue),
        DEFAULT_CONFIG,
        { readme: null },
        { get: async () => undefined, put: async () => {}, delete: async () => false, invalidate: async () => 0 },
        async providerId => ({
          scope: 'test', providerId, contentHash: { algorithm: 'sha256', digest: providerId, encoding: 'hex' },
        }),
      ),
    ];
    for (const graph of graphs) {
      expect(graph.nodes).toEqual([]);
      expect(graph.clusters.map(c => c.id)).not.toContain('withheld-cluster');
    }
  });

  it.each([
    '  - id: a\n    file: secret.md\n',
    '  - id: a\n    file: secret.md\n    split: headings\n',
    '  - id: a\n    files: [secret.md]\n',
    '  - id: a\n    glob: "*.md"\n    each: file\n',
  ])('does not read restricted Markdown through loadNodeMap: %j', async (entry) => {
    const nodes = await loadNodeMap(
      `nodes:\n${entry}`,
      async () => `---\naccess: restricted\n---\n${sectioned}`,
      async () => ['secret.md'],
    );
    expect(nodes).toEqual([]);
  });
});

describe('access inspection of listed Markdown', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('normalizes nodemap file spellings before reading them', async () => {
    const files: Record<string, string> = { 'content/open.md': '# Open\n', 'content/two.md': '# Two\n' };
    const raw = 'nodes:\n  - id: a\n    file: ./content/open.md\n  - id: b\n    files: [content//two.md]\n';
    const read = async (path: string) => files[path] ?? null;

    const collected = await collectNodemapData(raw, [], read, async () => []);
    expect(collected.unavailableNodemapPaths).toEqual([]);
    expect(Object.keys(collected.nodemapFiles).sort()).toEqual(['content/open.md', 'content/two.md']);
    expect((await loadNodeMap(raw, read)).map(n => n.id)).toEqual(['a', 'b']);
  });

  it('reads directory Markdown concurrently with a bound', async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 30 }, (_, i) => ({ path: `docs/${i}.md`, type: 'blob' as const }));
    await collectNodemapData(
      'nodes:\n  - id: d\n    directory: docs\n',
      items,
      async () => {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 1));
        active--;
        return '# Open\n';
      },
      async () => items,
    );
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it('leaves restricted tree-only and theme files out of a filesystem manifest', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const root = await mkdtemp(join(tmpdir(), 'kbe-tree-access-'));
    try {
      const write = async (path: string, text: string) => {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      };
      await write('docs/secret.md', withheldMarkdown);
      await write('docs/open.md', '# Open\n');
      await write('content/theme.md', withheldMarkdown);
      await write('content/config.yaml', 'title: T\ntheme:\n  themesFile: ./content/theme.md\n');

      const manifest = await buildManifest(new FileSystemSource(root, { repo: 'acme/demo' }));
      const paths = manifest.tree.map(item => item.path);
      expect(paths).toContain('docs/open.md');
      expect(paths).not.toContain('docs/secret.md');
      expect(paths).not.toContain('content/theme.md');
      expect(JSON.stringify(manifest)).not.toContain(secret);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('checks tree-only and theme files from GitHub, failing closed and reusing reads', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetch = githubFetch({
      'content/config.yaml': 'title: T\nsource:\n  path: content\ntheme:\n  themesFile: theme.md\n',
      'content/open.md': '# Open\n',
      'theme.md': withheldMarkdown,
      'docs/secret.md': withheldMarkdown,
      'docs/public.md': '# Public\n',
      'docs/broken.md': null,
    });
    vi.stubGlobal('fetch', fetch);

    const manifest = await buildManifest(
      new GitHubApiSource({ owner: 'acme', repo: 'demo', branch: 'main' }),
    );
    const paths = manifest.tree.map(item => item.path);
    expect(paths).toContain('docs/public.md');
    expect(paths).toContain('content/open.md');
    expect(paths).not.toContain('docs/secret.md');
    expect(paths).not.toContain('docs/broken.md');
    expect(paths).not.toContain('theme.md');
    expect(JSON.stringify(manifest)).not.toContain(secret);
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('content/open.md'))).toHaveLength(1);
    expect(warn.mock.calls.flat().join('\n')).toContain('Could not read 1 Markdown file');
  });
});

function registryWith(provider: GraphProvider): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(provider);
  return registry;
}

/** A GitHub API stand-in; a `null` file is listed in the tree but cannot be read. */
function githubFetch(files: Record<string, string | null>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.pathname.includes('/git/trees/')) {
      return json({ tree: Object.keys(files).map(path => ({ path, type: 'blob', size: 10 })) });
    }
    const contents = url.pathname.split('/contents/')[1];
    if (contents !== undefined) {
      const text = files[decodeURIComponent(contents)];
      return typeof text === 'string'
        ? json({ content: Buffer.from(text).toString('base64') })
        : new Response('', { status: 404 });
    }
    return new Response('', { status: 404 });
  });
}

describe('address ownership of withheld authored documents', () => {
  const doc = (frontmatter: string, body = '') => `---\n${frontmatter}\n---\n${body}\n`;

  it.each([
    ['an identity', 'identity: kg://target', false],
    ['a rich-Markdown id', 'id: kg://target\ndisplay: rich-markdown', false],
    ['an identity with the store on', 'identity: kg://target', true],
  ])('keeps %s when loading', async (_name, owned, stored) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const to = 'kg://target';
      const data = makeData({
        tree: [],
        nodemapRaw: null,
        nodemapFiles: {},
        nodemapDirs: {},
        authoredContent: {
          'content/a.md': doc(`id: a\nconnections:\n  - to: ${to}\n    description: leads`),
          'content/secret.md': doc(`title: ${secret}\n${owned}\naccess: restricted`, secret),
          // Without the withheld owner, the address would fall back to this id.
          'content/target.md': doc('id: target'),
        },
      });
      const { graph } = await loadKnowledgeBase(
        sourceFor(data),
        DEFAULT_CONFIG,
        stored ? { VITE_KB_GRAPH_STORE: 'sqlite' } : {},
        stored ? { graphStore: { byteStore: new MemorySqliteByteStore() } } : {},
      );

      expect(graph.nodes.map(node => node.id).sort()).toEqual(['a', 'target']);
      expect(graph.edges.filter(edge => edge.source !== 'inferred')).toEqual([]);
      expect(JSON.stringify(graph)).not.toContain(secret);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"a" links to "${to}"`));
    } finally {
      warn.mockRestore();
    }
  });
});
