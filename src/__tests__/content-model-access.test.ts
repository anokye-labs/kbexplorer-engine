import { describe, expect, it } from 'vitest';
import { loadFixtureSource } from '../content-model/__tests__/fixtures';
import { DEFAULT_CONFIG } from '../default-config';
import { loadKnowledgeBase } from '../loader';
import { buildManifest } from '../sources/build-manifest';
import { ManifestSource } from '../sources/manifest-source';
import type { RepoData, RepoSource } from '../sources/repo-data';

describe('content-model companion access', () => {
  it.each([true, false])('omits a withheld companion with nodemap copy: %s', async (hasNodemapCopy) => {
    const model = loadFixtureSource();
    const companion = 'squads/game-assist.md';
    const path = `nested/model/${companion}`;
    const secret = 'CONTENT-MODEL-RESTRICTED-BODY';
    const raw = `---\naccess: restricted\n---\n${secret}`;
    const data: RepoData = {
      repo: 'test/repo',
      tree: [{ path, type: 'blob', mode: '', sha: '', url: '' }],
      authoredContent: {},
      nodemapRaw: null,
      nodemapFiles: hasNodemapCopy ? { [path]: raw } : {},
      listFiles: async () => [],
      issues: [], pullRequests: [], commits: [], branches: [], repoMetadata: null, releases: [],
      structuralFiles: {}, structuredNodeMapRaw: null, readme: null,
      contentModel: { root: 'nested/model', files: { ...model.files, [companion]: raw } },
    };
    const source = { getRepoData: async () => data } as RepoSource;
    const manifest = await buildManifest(source);
    expect(manifest.contentModel?.files[companion]).toBeUndefined();
    expect(manifest.contentModel?.files['squads/game-assist.yaml']).toBeDefined();
    expect(JSON.stringify(manifest)).not.toContain(secret);
    expect(manifest.tree.some(item => item.path === path)).toBe(false);

    const privateManifest = await buildManifest(source, { includeWithheld: true });
    expect(privateManifest.contentModel?.files[companion]).toBe(raw);
    for (const input of [source, new ManifestSource(privateManifest, DEFAULT_CONFIG)]) {
      const { graph } = await loadKnowledgeBase(input, DEFAULT_CONFIG);
      const squad = graph.nodes.find(node => node.identity === 'kg://xbox.com/squads/personalization/game-assist');
      expect(squad).toBeDefined();
      expect(squad?.rawContent).not.toContain(secret);
    }
  });
});
