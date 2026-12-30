/**
 * Slice 4/5 (anokye-labs/kbexplorer-template#472) — Source abstraction contract
 * tests, ported from template's `src/engine/__tests__/sources.test.ts`.
 *
 * Verifies the situational (per-retrieval) affordance model, the first-class
 * staging-area link, and the strict Git ≠ GitHub resource-family separation —
 * plus the read-only ManifestSource invariant. Fully self-contained: the API
 * source's fetch is seeded directly, so there is no network access.
 */
import { describe, it, expect, vi } from 'vitest';
import { hasAffordance, stagingAreaLink, STAGING_AREA_REL } from '@anokye-labs/kbexplorer-core';
import { DEFAULT_CONFIG } from '../default-config';
import { GitHubApiSource } from '../sources/github-api-source';
import { ManifestSource } from '../sources/manifest-source';
import type { RepoManifest } from '../sources/repo-manifest';
import { loadKnowledgeBase } from '../loader';

/** Inject a resolved fetch so the API source needs no network. */
function seedSource(): GitHubApiSource {
  const src = new GitHubApiSource(DEFAULT_CONFIG.source, 'standard');
  (src as unknown as { fetchPromise: Promise<unknown> }).fetchPromise = Promise.resolve({
    issues: [{ number: 1, title: 'An issue', state: 'open', labels: [], body: '', html_url: '', user: { login: 'a' }, assignees: [] }],
    pullRequests: [{ number: 2, title: 'A PR', state: 'open', labels: [], body: '', html_url: '', created_at: '', updated_at: '', user: { login: 'a' }, assignees: [] }],
    tree: [{ path: 'src/a.ts', type: 'blob' }, { path: 'src', type: 'tree' }],
    readme: null,
    commits: [{ sha: 'abc123', commit: { message: 'init', author: { name: 'a', date: '' } }, html_url: '' }],
    releases: [{ tag_name: 'v1.0.0', name: 'v1', body: '', html_url: '', published_at: '' }],
    authoredContent: {},
    structuralFiles: {},
    structuredNodeMapRaw: null,
    config: DEFAULT_CONFIG,
  });
  return src;
}

describe('GitHubApiSource — per-retrieval situational affordances', () => {
  it('returns read-only for a plain file read', async () => {
    const files = await seedSource().retrieve({ kind: 'file' });
    const file = files.find(r => r.kind === 'file');
    expect(file).toBeDefined();
    expect(file!.affordances).toEqual(['read']);
    expect(stagingAreaLink(file!)).toBeUndefined();
  });

  it('returns read/write/stage for the same file against a writable worktree', async () => {
    const files = await seedSource().retrieve({ kind: 'file', worktree: true });
    const file = files.find(r => r.kind === 'file')!;
    expect(hasAffordance(file, 'write')).toBe(true);
    expect(hasAffordance(file, 'stage')).toBe(true);
    // Writable but not yet staged — no staging-area link.
    expect(stagingAreaLink(file)).toBeUndefined();
  });

  it('a staged file carries a first-class staging-area link', async () => {
    const files = await seedSource().retrieve({ kind: 'file', staged: true });
    const file = files.find(r => r.kind === 'file')!;
    const link = stagingAreaLink(file);
    expect(link).toBeDefined();
    expect(link!.rel).toBe(STAGING_AREA_REL);
    // The staging area it links to is itself retrievable.
    const area = await seedSource().get(link!.href);
    expect(area?.kind).toBe('staging-area');
  });
});

describe('GitHubApiSource — Git ≠ GitHub families', () => {
  it('exposes git resources under git:// and github resources under github://', async () => {
    const all = await seedSource().retrieve({});
    const byKind = (k: string) => all.filter(r => r.kind === k);

    for (const k of ['file', 'tree', 'commit']) {
      expect(byKind(k).every(r => r.href.startsWith('git://'))).toBe(true);
    }
    for (const k of ['issue', 'pull-request', 'release']) {
      expect(byKind(k).every(r => r.href.startsWith('github://'))).toBe(true);
    }
    // GitHub operations (merge/comment) never leak onto git resources.
    expect(byKind('file').some(r => hasAffordance(r, 'merge'))).toBe(false);
    expect(byKind('pull-request').some(r => hasAffordance(r, 'merge'))).toBe(true);
  });

  it('fetches mapped content and structural files while keeping origin keys physical', async () => {
    const physical = 'packages/app/.github/workflows/ci.yml';
    const guide = 'packages/app/docs/guide.md';
    const src = new GitHubApiSource(DEFAULT_CONFIG.source, 'standard');
    (src as unknown as { fetchPromise: Promise<unknown> }).fetchPromise = Promise.resolve({
      issues: [],
      pullRequests: [],
      tree: [{ path: physical, type: 'blob', size: 12 }, { path: guide, type: 'blob' }],
      readme: null,
      commits: [],
      releases: [],
      branches: [],
      repoMetadata: null,
      authoredContent: {},
      structuralFiles: {},
      structuredNodeMapRaw: null,
      contentModel: null,
      config: DEFAULT_CONFIG,
      themeFileRaw: null,
      nodemapRaw: null,
      nodemapFiles: {},
      nodemapDirs: {},
    });
    const encoded = btoa('name: CI');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ content: encoded, encoding: 'base64' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));

    try {
      const data = await src.getRepoData({
        pathMappings: [
          { from: 'packages/app/.github', to: '.github' },
          { from: 'packages/app/docs', to: 'content' },
        ],
      });
      expect(data.structuralFiles[physical]).toBe('name: CI');
      expect(data.authoredContent[guide]).toBe('name: CI');
      expect(data.contentOrigins).toEqual({ [guide]: 'snapshot' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('ManifestSource — read-only', () => {
  const manifest = {
    configRaw: null,
    authoredContent: {},
    tree: [{ path: 'README.md', type: 'blob' as const }],
    readme: null,
    issues: [{ number: 1, title: 'x', state: 'open', labels: [], body: '', html_url: '' }],
    pullRequests: [],
    commits: [],
    generatedAt: '',
  } as unknown as RepoManifest;

  it('every retrieved resource is read-only', async () => {
    const src = new ManifestSource(manifest, DEFAULT_CONFIG);
    const all = await src.retrieve({});
    expect(all.length).toBeGreaterThan(0);
    for (const r of all) {
      expect(r.affordances).toEqual(['read']);
      expect(stagingAreaLink(r)).toBeUndefined();
    }
  });

  describe('ManifestSource tree exclusions', () => {
    const generated = 'src/generated/repo-manifest.json';
    const mappings = [
      { from: 'packages/template-atlas/src', to: 'src' },
      { from: 'packages/template-atlas/public', to: 'public' },
      { from: 'packages/template-atlas/canvas.html', to: 'canvas.html' },
    ];
    const manifest: RepoManifest = {
      configRaw: null, authoredContent: {}, readme: null, issues: [], pullRequests: [], commits: [], generatedAt: '',
      tree: [
        { path: 'packages/template-atlas/src/views/ReadingView.tsx', type: 'blob' },
        { path: 'packages/template-atlas/public/favicon.svg', type: 'blob' },
        { path: 'packages/template-atlas/canvas.html', type: 'blob' },
        { path: 'src', type: 'tree' },
        { path: 'src/generated', type: 'tree' },
        { path: generated, type: 'blob' },
      ],
    };
    const load = (source: ManifestSource) => loadKnowledgeBase(DEFAULT_CONFIG, { source, pathMappings: mappings });

    it('excludes the generated file and newly empty ancestors before mapping without changing the manifest', async () => {
      await expect(load(new ManifestSource(manifest, DEFAULT_CONFIG)))
        .rejects.toThrow('pathMappings collision: logical directory "src" has multiple physical source directories');
      const source = new ManifestSource(manifest, DEFAULT_CONFIG, { excludeTreeFiles: [generated] });
      const graph = await load(source);
      expect(graph.nodes.some(node => node.id === 'file-src/views/ReadingView.tsx')).toBe(true);
      expect((await source.getRepoData()).tree).toEqual(manifest.tree.slice(0, 3));
      expect((await source.retrieve({})).map(resource => resource.href)).not.toContain(`git://${DEFAULT_CONFIG.source.repo}/${generated}`);
      expect(manifest.tree).toHaveLength(6);
    });

    it('does not hide other physical files or directories under excluded ancestors', async () => {
      for (const extra of [
        { path: 'src/real.ts', type: 'blob' as const },
        { path: 'src/empty', type: 'tree' as const },
        { path: 'src/generated/real.ts', type: 'blob' as const },
        { path: 'src/generated/deep/nested/real.ts', type: 'blob' as const },
      ]) {
        const source = new ManifestSource(
          { ...manifest, tree: [...manifest.tree, extra] }, DEFAULT_CONFIG, { excludeTreeFiles: [generated] },
        );
        await expect(load(source))
          .rejects.toThrow('pathMappings collision: logical directory "src" has multiple physical source directories');
        expect((await source.getRepoData()).tree).toContainEqual(extra);
        expect((await source.getRepoData()).tree).toContainEqual({ path: 'src', type: 'tree' });
        if (extra.path.startsWith('src/generated/')) {
          expect((await source.getRepoData()).tree).toContainEqual({ path: 'src/generated', type: 'tree' });
        }
      }
    });

    it('keeps genuine duplicate file collisions and does not prune unrelated empty directories', async () => {
      const input: RepoManifest = {
        ...manifest,
        tree: [
          ...manifest.tree,
          { path: 'src/views/ReadingView.tsx', type: 'blob' },
          { path: 'empty', type: 'tree' },
        ],
      };
      const source = new ManifestSource(input, DEFAULT_CONFIG, { excludeTreeFiles: [generated, 'missing.json'] });
      const paths = (await source.getRepoData()).tree.map(item => item.path);
      expect(paths).toContain('empty');
      expect(paths).toContain('src');
      expect(paths).not.toContain('src/generated');
      await expect(load(source)).rejects.toThrow(/pathMappings collision/);
    });

    it('matches exact blob paths only and leaves other manifest fields untouched', async () => {
      const input: RepoManifest = {
        ...manifest,
        authoredContent: { [generated]: 'content' },
        tree: [
          { path: 'src', type: 'tree' },
          { path: 'src/generated', type: 'tree' },
          { path: generated, type: 'blob' },
          { path: `${generated}.backup`, type: 'blob' },
        ],
      };
      const source = new ManifestSource(input, DEFAULT_CONFIG, { excludeTreeFiles: [generated] });
      const data = await source.getRepoData();
      expect(data.tree).toEqual(input.tree.filter(item => item.path !== generated));
      expect(data.authoredContent).toEqual(input.authoredContent);
      expect(await source.get(`git://${DEFAULT_CONFIG.source.repo}/${generated}`)).toBeUndefined();
    });

    it('does not remove directories when the excluded blob is absent', async () => {
      const input: RepoManifest = {
        ...manifest,
        tree: [{ path: 'src', type: 'tree' }, { path: 'src/generated', type: 'tree' }],
      };
      const source = new ManifestSource(input, DEFAULT_CONFIG, { excludeTreeFiles: [generated] });
      expect((await source.getRepoData()).tree).toEqual(input.tree);
    });

    it('only removes named blobs and ancestor directories made empty by those removals', async () => {
      const input: RepoManifest = {
        ...manifest,
        tree: [
          { path: 'src', type: 'tree' },
          { path: 'src/generated', type: 'tree' },
          { path: 'src/generated/nested', type: 'tree' },
          { path: generated, type: 'blob' },
          { path: 'src/generated/nested/second.json', type: 'blob' },
          { path: 'src/generated/keep', type: 'tree' },
          { path: 'unrelated/empty', type: 'tree' },
        ],
      };
      const source = new ManifestSource(input, DEFAULT_CONFIG, {
        excludeTreeFiles: [generated, 'src/generated/nested/second.json', 'src/generated/keep'],
      });
      expect((await source.getRepoData()).tree).toEqual([
        { path: 'src', type: 'tree' },
        { path: 'src/generated', type: 'tree' },
        { path: 'src/generated/keep', type: 'tree' },
        { path: 'unrelated/empty', type: 'tree' },
      ]);
    });
  });

  it('possibleAffordances advertises read only (no staging area)', () => {
    const src = new ManifestSource(manifest, DEFAULT_CONFIG);
    expect(src.possibleAffordances).toEqual(['read']);
  });
});
