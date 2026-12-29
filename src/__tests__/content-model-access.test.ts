import { describe, expect, it } from 'vitest';
import { loadFixtureSource } from '../content-model/__tests__/fixtures';
import { DEFAULT_CONFIG } from '../default-config';
import { loadKnowledgeBase } from '../loader';
import { buildManifest } from '../sources/build-manifest';
import { ManifestSource } from '../sources/manifest-source';
import type { RepoData, RepoSource } from '../sources/repo-data';

describe('content-model companion access', () => {
  it('omits a configured non-Markdown companion even when an earlier inventory contains it', async () => {
    const model = loadFixtureSource();
    const companion = 'squads/game-assist.txt';
    const path = `nested/model/${companion}`;
    const secret = 'RESTRICTED-TEXT-COMPANION';
    const raw = `---\naccess: restricted\n---\n${secret}`;
    model.files['schema/conventions.yaml'] = model.files['schema/conventions.yaml']!.replace(
      'companionExt: .md', 'companionExt: .txt',
    );
    model.files[companion] = raw;
    model.files['misc/notes.txt'] = '---\naccess: restricted\n---\nUnrelated text';
    const data: RepoData = {
      repo: 'test/repo', tree: [{ path, type: 'blob' }], authoredContent: {},
      nodemapRaw: null, structuralFiles: { [path]: raw }, structuredNodeMapRaw: null,
      readme: null, contentModel: { root: 'nested/model', files: model.files },
      listFiles: async () => [], issues: [], pullRequests: [], commits: [], branches: [],
      repoMetadata: null, releases: [],
    };
    const manifest = await buildManifest({ getRepoData: async () => data } as RepoSource);
    expect(manifest.contentModel?.files[companion]).toBeUndefined();
    expect(manifest.contentModel?.files['squads/game-assist.yaml']).toBeDefined();
    expect(manifest.contentModel?.files['misc/notes.txt']).toContain('Unrelated text');
    expect(JSON.stringify(manifest)).not.toContain(secret);
  });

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
