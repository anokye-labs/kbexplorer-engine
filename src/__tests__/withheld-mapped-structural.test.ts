import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../default-config';
import { buildStructuralFileNode } from '../providers/structural-provider';
import { buildManifest } from '../sources/build-manifest';
import type { RepoData, RepoSource } from '../sources/repo-data';
import { loadKnowledgeBase } from '../loader';
import { StructuralProvider } from '../providers/structural-provider';

const restricted = `---
access: restricted
---
MAPPED-STRUCTURAL-SECRET`;

function repoData(structuralFiles: Record<string, string>): RepoData {
  return {
    repo: 'acme/demo',
    tree: Object.keys(structuralFiles).map(path => ({ path, type: 'blob' as const })),
    authoredContent: {},
    nodemapRaw: null,
    structuralFiles,
    structuredNodeMapRaw: null,
    contentModel: null,
    readme: null,
    unavailableNodemapPaths: [],
    withheldPaths: [],
    listFiles: async () => [],
    issues: [],
    pullRequests: [],
    commits: [],
    branches: [],
    repoMetadata: null,
    releases: [],
  };
}

afterEach(() => vi.restoreAllMocks());

describe('mapped structural access inventory', () => {
  it('warns once for an unknown access label on mapped logical and physical Markdown spellings', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unknown = `---
access: resticted
---
UNKNOWN-STRUCTURAL-LABEL`;

    expect(buildStructuralFileNode(
      '.github/secret.md',
      unknown,
      { rules: [] },
      'repo',
      'packages/app/.github/secret.md',
    )).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('checks both logical and physical Markdown spellings for a direct build', () => {
    expect(buildStructuralFileNode(
      '.github/SKILL.md',
      restricted,
      { rules: [] },
      'repo',
      'packages/app/.github/secret.txt',
    )).toBeNull();
  });

  it('filters mapped physical structural input in the direct provider', async () => {
    const data = repoData({ 'packages/app/secret.txt': restricted });
    const provider = new StructuralProvider(
      data.structuralFiles,
      null,
      'repo-meta',
      () => '.github/skills/demo/SKILL.md',
    );
    const result = await provider.resolve(DEFAULT_CONFIG, []);
    expect(result.nodes).toEqual([]);
  });

  it('keeps mapped structural content out of the graph and manifest', async () => {
    const getRepoData = vi.fn(async () => repoData({
      'packages/app/secret.txt': restricted,
    }));
    const source = { getRepoData } as unknown as RepoSource;
    const pathMappings = [{ from: 'packages/app/secret.txt', to: '.github/skills/demo/SKILL.md' }];

    const graph = await loadKnowledgeBase(DEFAULT_CONFIG, { source, pathMappings });
    expect(JSON.stringify(graph)).not.toContain('MAPPED-STRUCTURAL-SECRET');

    const manifest = await buildManifest(source, {
      generatedAt: 'fixed',
      pathMappings,
    });
    expect(getRepoData).toHaveBeenCalledWith({
      pathMappings,
    });
    expect(manifest.structuralFiles).toBeUndefined();
    const snapshotWithoutMapping = await buildManifest(source, { generatedAt: 'fixed' });
    expect(snapshotWithoutMapping.structuralFiles).toBeUndefined();
  });
});
