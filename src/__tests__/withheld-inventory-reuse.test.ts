import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../default-config';
import { loadKnowledgeBase } from '../loader';
import { AuthoredProvider } from '../providers/authored-provider';
import type { RepoData, RepoSource } from '../sources/repo-data';
import { inspectListedMarkdown, warnUnreadableMarkdown } from '../sources/inspect-markdown';
import { buildProviderResultCacheKey } from '../store/fingerprint';
import * as withheld from '../withheld';
import * as parser from '../parser';

const restricted = '---\naccess: restricted\n---\nPrivate\n';

function makeData(): RepoData {
  return {
    repo: 'acme/demo',
    tree: [{ path: 'README.md', type: 'blob' }],
    authoredContent: { 'docs/private.md': restricted },
    nodemapRaw: 'nodes: []',
    nodemapFiles: {},
    nodemapDirs: {},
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
    readme: restricted,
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

afterEach(() => vi.restoreAllMocks());

describe('withheld inventory reuse', () => {
  it('collects the inventory once for provider registration and README filtering', async () => {
    const data = makeData();
    data.nodemapRaw = null;
    const collect = vi.spyOn(withheld, 'collectWithheldPaths');

    const graph = await loadKnowledgeBase(sourceFor(data), DEFAULT_CONFIG);

    expect(collect).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(graph.graph)).not.toContain('Private');
  });

  it('reuses a collected inventory for cache keys without weakening direct provider checks', async () => {
    const data = makeData();
    const collect = vi.spyOn(withheld, 'collectWithheldPaths');
    const inventory = withheld.collectWithheldPaths(data);

    const source = sourceFor(data);
    for (const providerId of ['files', 'authored', 'authored-rich-markdown', 'structural', 'content-model']) {
      await buildProviderResultCacheKey(
        source, DEFAULT_CONFIG, data, providerId, undefined, undefined, undefined, inventory,
      );
    }

    expect(collect).toHaveBeenCalledTimes(1);
    expect(withheld.isWithheldPath('README.md', inventory)).toBe(true);

    const provider = new AuthoredProvider(
      {},
      'nodes:\n  - id: private\n    file: docs/private.md\n',
      { 'docs/private.md': restricted },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new Set(['docs/unrelated.md']),
    );
    expect((await provider.resolve(DEFAULT_CONFIG, [])).nodes).toEqual([]);
  });

  it('deduplicates canonical paths during source inspection and unreadable warnings', async () => {
    const read = vi.fn(async () => null);
    const inspected = await inspectListedMarkdown([
      { path: 'docs/private.md', type: 'blob' },
      { path: 'docs//private.md', type: 'blob' },
      { path: './docs/private.md', type: 'blob' },
    ], read);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    warnUnreadableMarkdown([...inspected.unavailablePaths, 'docs//private.md']);

    expect(read).toHaveBeenCalledTimes(1);
    expect(inspected.unavailablePaths).toEqual(['docs/private.md']);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[kbexplorer] Could not read 1 Markdown file to check access, so it is withheld.',
    );
  });

  it('inspects repeated authored content once across maps, including arbitrary extensions', () => {
    const data = makeData();
    const raw = '---\naccess: restricted\n---\nPrivate non-Markdown extension\n';
    data.authoredContent = { 'docs/private.txt': raw };
    data.nodemapFiles = { './docs/private.txt': raw };
    data.structuralFiles = { 'docs//private.txt': raw };
    data.readme = null;
    const readLabel = vi.spyOn(parser, 'readDocumentAccessLabel');

    expect(withheld.collectWithheldPaths(data)).toEqual(new Set(['docs/private.txt']));
    expect(readLabel).toHaveBeenCalledOnce();
    expect(readLabel).toHaveBeenCalledWith('docs/private.txt', raw);
  });

  it('inspects repeated Markdown content for a canonical path only once across maps', () => {
    const data = makeData();
    data.authoredContent = { 'docs/private.md': restricted };
    data.nodemapFiles = { './docs/private.md': restricted };
    data.structuralFiles = { 'docs//private.md': restricted };
    data.readme = null;
    const readLabel = vi.spyOn(parser, 'readDocumentAccessLabel');

    expect(withheld.collectWithheldPaths(data)).toEqual(new Set(['docs/private.md']));
    expect(readLabel).toHaveBeenCalledOnce();
    expect(readLabel).toHaveBeenCalledWith('docs/private.md', restricted);
  });
});
