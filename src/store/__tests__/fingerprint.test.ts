import { describe, expect, it } from 'vitest';
import type { KBConfig } from '@anokye-labs/kbexplorer-core';
import { DEFAULT_CONFIG } from '../../default-config';
import type { RepoData, RepoSource } from '../../sources/repo-data';
import { buildProviderResultCacheKey } from '../fingerprint';

const source: RepoSource = {
  id: 'manifest',
  name: 'Manifest',
  possibleAffordances: ['read'],
  async retrieve() { return []; },
  async get() { return undefined; },
  async getRepoData() { return data; },
};

const config: KBConfig = {
  ...DEFAULT_CONFIG,
  source: { ...DEFAULT_CONFIG.source, owner: 'anokye-labs', repo: 'kbexplorer-template', branch: 'main' },
};

const data: RepoData = {
  repo: 'kbexplorer-template',
  tree: [{ path: 'README.md', mode: '100644', type: 'blob', sha: 'a', size: 1, url: 'https://example.test/tree/readme' }],
  authoredContent: { 'content/a.md': '# A' },
  nodemapRaw: null,
  nodemapFiles: {},
  nodemapDirs: {},
  listFiles: async () => [],
  issues: [{
    number: 1,
    title: 'Issue',
    body: 'Body',
    state: 'open',
    labels: [],
    assignees: [],
    html_url: 'https://example.test/1',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }],
  pullRequests: [],
  commits: [],
  branches: [],
  repoMetadata: null,
  releases: [],
  structuralFiles: {},
  structuredNodeMapRaw: null,
  contentModel: null,
  readme: '# Readme',
};

describe('graph store fingerprints', () => {
  it('invalidates access-filtered providers when a known path becomes withheld', async () => {
    const open = {
      ...data,
      authoredContent: { 'content/a.md': '---\naccess: public\n---\nOpen' },
    };
    const restricted = {
      ...open,
      authoredContent: { 'content/a.md': '---\naccess: restricted\n---\nOpen' },
    };
    for (const providerId of ['files', 'authored', 'authored-rich-markdown', 'structural', 'content-model', 'provider-pipeline']) {
      const before = await buildProviderResultCacheKey(source, config, open, providerId);
      const after = await buildProviderResultCacheKey(source, config, restricted, providerId);
      expect(after.contentHash).not.toEqual(before.contentHash);
    }
    expect(await buildProviderResultCacheKey(source, config, open, 'work'))
      .toEqual(await buildProviderResultCacheKey(source, config, restricted, 'work'));
  });

  it('invalidates rich-Markdown cache entries when a known path becomes unavailable', async () => {
    const unavailable = { ...data, unavailableNodemapPaths: ['content/a.md'] };
    const before = await buildProviderResultCacheKey(source, config, data, 'authored-rich-markdown');
    const after = await buildProviderResultCacheKey(source, config, unavailable, 'authored-rich-markdown');
    expect(after.contentHash).not.toEqual(before.contentHash);
  });

  it('keys file grouping options without invalidating unrelated providers', async () => {
    for (const providerId of ['files', 'provider-pipeline']) {
      const before = await buildProviderResultCacheKey(source, config, data, providerId);
      const explicitDefault = await buildProviderResultCacheKey(source, config, data, providerId, undefined, {
        maxDirectoryDepth: 2,
      });
      const after = await buildProviderResultCacheKey(source, config, data, providerId, undefined, {
        maxDirectoryDepth: 4,
      });
      expect(explicitDefault).toEqual(before);
      expect(after.contentHash.digest).not.toBe(before.contentHash.digest);
      expect(after.variant).toContain('template-graph-derivation-v10');
    }
    const before = await buildProviderResultCacheKey(source, config, data, 'work');
    const after = await buildProviderResultCacheKey(source, config, data, 'work', undefined, {
      maxDirectoryDepth: 4,
    });
    expect(after).toEqual(before);
  });

  it('invalidates every provider only when path mappings are given', async () => {
    const key = (providerId: string, mappings?: Array<{ from: string; to: string }>) =>
      buildProviderResultCacheKey(source, config, data, providerId, undefined, undefined, mappings);
    const mappings = [{ from: 'a/src', to: 'src' }, { from: 'a/public', to: 'public' }];
    for (const providerId of ['files', 'authored', 'work']) {
      expect(await key(providerId, [])).toEqual(await key(providerId));
      expect((await key(providerId, mappings)).contentHash).not.toEqual((await key(providerId)).contentHash);
      expect(await key(providerId, [...mappings].reverse())).toEqual(await key(providerId, mappings));
    }
  });

  it('is stable for unchanged provider inputs', async () => {
    const first = await buildProviderResultCacheKey(source, config, data, 'files');
    const second = await buildProviderResultCacheKey(source, config, data, 'files');

    expect(second).toEqual(first);
  });

  it('includes file inventory in authored fingerprints only for mapped loads', async () => {
    const changedTree = {
      ...data,
      tree: [...data.tree, { path: 'scripts/build.ts', mode: '100644', type: 'blob' as const, sha: 'b', url: '' }],
    };
    const key = (repoData: RepoData, mappings?: Array<{ from: string; to: string }>) =>
      buildProviderResultCacheKey(source, config, repoData, 'authored', undefined, undefined, mappings);
    const mappings = [{ from: 'packages/app/src', to: 'src' }];

    expect(await key(changedTree)).toEqual(await key(data));
    expect((await key(changedTree, mappings)).contentHash).not.toEqual((await key(data, mappings)).contentHash);
  });

  it('includes hidden mapping inventory in the mapped authored fingerprint', async () => {
    const before: RepoData = { ...data, tree: [], pathMappingTree: [] };
    const after: RepoData = {
      ...before,
      pathMappingTree: [{ path: 'scripts/build.ts', type: 'blob' }],
    };
    const mappings = [{ from: 'packages/app/src', to: 'src' }];
    const key = (repoData: RepoData, selectedMappings?: typeof mappings) =>
      buildProviderResultCacheKey(source, config, repoData, 'authored', undefined, undefined, selectedMappings);

    expect(await key(after)).toEqual(await key(before));
    expect((await key(after, mappings)).contentHash).not.toEqual((await key(before, mappings)).contentHash);
  });

  it('scopes source changes to the provider data slice', async () => {
    const changedTree = {
      ...data,
      tree: [{ path: 'README.md', mode: '100644', type: 'blob' as const, sha: 'b', size: 1, url: 'https://example.test/tree/readme' }],
    };

    const filesBefore = await buildProviderResultCacheKey(source, config, data, 'files');
    const filesAfter = await buildProviderResultCacheKey(source, config, changedTree, 'files');
    const workBefore = await buildProviderResultCacheKey(source, config, data, 'work');
    const workAfter = await buildProviderResultCacheKey(source, config, changedTree, 'work');

    expect(filesAfter.contentHash.digest).not.toBe(filesBefore.contentHash.digest);
    expect(workAfter.contentHash.digest).toBe(workBefore.contentHash.digest);
  });

  it('invalidates provider and config fingerprints independently', async () => {
    const changedIssue = {
      ...data,
      issues: [{ ...data.issues[0]!, title: 'Changed issue' }],
    };
    const changedConfig = {
      ...config,
      people: { minActiveItems: 2 },
    } satisfies KBConfig;

    const workBefore = await buildProviderResultCacheKey(source, config, data, 'work');
    const workAfter = await buildProviderResultCacheKey(source, config, changedIssue, 'work');
    const filesBefore = await buildProviderResultCacheKey(source, config, data, 'files');
    const filesAfterConfig = await buildProviderResultCacheKey(source, changedConfig, data, 'files');

    expect(workAfter.contentHash.digest).not.toBe(workBefore.contentHash.digest);
    expect(filesAfterConfig.contentHash.digest).not.toBe(filesBefore.contentHash.digest);
    expect(workBefore.providerId).toBe('work');
    expect(filesBefore.providerId).toBe('files');
  });
});
