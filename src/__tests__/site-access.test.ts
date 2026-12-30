/**
 * Site access rules (anokye-labs/kbexplorer#168): how they are read, which rule
 * wins, and what a built manifest and a loaded graph hold as a result.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';
import { DEFAULT_CONFIG } from '../default-config';
import { loadKnowledgeBase } from '../loader';
import { loadConfig } from '../parser';
import {
  applySiteAccess,
  canSee,
  parseSiteAccess,
  parseSiteAccessFromConfig,
  resolveSiteAudience,
  type SiteAudience,
} from '../site-access';
import { buildManifest, type BuildManifestOptions } from '../sources/build-manifest';
import { ManifestSource } from '../sources/manifest-source';
import type { RepoData, RepoSource } from '../sources/repo-data';

const SECRET = 'PHRASE-THAT-MUST-NOT-SHIP';
const EXAMPLE = `title: Demo # keep me
access:
  default: github
  rules:
    - what: [docs, releases]
      who: everyone
    - what: [issues, pull-requests, commits, branches]
      who: collaborators
    - path: content/internal/**
      who: collaborators
`;

const doc = (id: string, body: string, frontmatter = '') =>
  `---\nid: ${id}\ntitle: ${id}\ncluster: docs\n${frontmatter}---\n\n${body}\n`;
const blob = (path: string) => ({ path, type: 'blob' as const });
const folder = (path: string) => ({ path, type: 'tree' as const });

function repoData(isPrivate: boolean | null, overrides: Partial<RepoData> = {}): RepoData {
  const issue = {
    number: 7, title: `Issue ${SECRET}`, body: SECRET, state: 'open', labels: [],
    html_url: 'https://github.com/acme/demo/issues/7', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  };
  return {
    repo: 'acme/demo',
    tree: [
      folder('content'), blob('content/open.md'), folder('content/internal'), blob('content/internal/plan.md'),
      folder('src'), blob('src/app.ts'), blob('README.md'),
    ],
    authoredContent: {
      'content/open.md': doc('open', 'Public text.'),
      'content/internal/plan.md': doc('plan', SECRET),
    },
    nodemapRaw: null,
    listFiles: async () => [],
    issues: [issue] as RepoData['issues'],
    pullRequests: [{ ...issue, number: 8, head_branch: 'secret-branch' }],
    commits: [{ sha: 'abc1234', commit: { message: SECRET, author: { name: 'A', date: '2026-01-01T00:00:00Z' } }, html_url: '' }] as RepoData['commits'],
    branches: [{ name: 'secret-branch', protected: false }],
    repoMetadata: isPrivate === null ? null : {
      name: 'demo', description: '', html_url: 'https://github.com/acme/demo', homepage: '', default_branch: 'main',
      stargazers_count: 0, forks_count: 0, private: isPrivate, topics: [], primary_language: '', languages: [],
      owner: { login: 'acme', avatar_url: '' },
    },
    releases: [{ tag_name: 'v1' }] as RepoData['releases'],
    structuralFiles: { '.github/workflows/ci.yml': 'on: push' },
    structuredNodeMapRaw: 'nodes: []',
    contentModel: { root: 'content-model', files: { 'teams/a.yaml': 'id: a' } },
    readme: '# Demo\n',
    ...overrides,
  };
}

const sourceOf = (data: RepoData) => ({ getRepoData: async () => data }) as unknown as RepoSource;
const build = (data: RepoData, options: BuildManifestOptions = {}) =>
  buildManifest(sourceOf(data), { configRaw: EXAMPLE, generatedAt: 'now', ...options });
const withRules = (yamlLines: string[]) => ['access:', ...yamlLines.map(line => `  ${line}`)].join('\n');

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());
const warnings = () => warn.mock.calls.flat().join('\n');

describe('reading the rules', () => {
  it.each([undefined, null, {}, { redactionBoundary: 'withhold' }])('%j sets no rules', access => {
    expect(parseSiteAccess(access)).toBeNull();
  });

  it('defaults to GitHub and accepts a single kind and path variants', () => {
    expect(parseSiteAccess({ rules: [{ what: 'issues', who: 'nobody' }, { path: './notes/', who: 'everyone' }] })).toEqual({
      default: 'github',
      rules: [{ what: ['issues'], who: 'nobody' }, { path: 'notes/**', who: 'everyone' }],
    });
    expect(parseSiteAccess({ default: 'nobody' })).toEqual({ default: 'nobody', rules: [] });
  });

  it.each([
    ['private', 'mapping'],
    [['a'], 'mapping'],
    [{ rule: [] }, 'unknown key "rule"'],
    [{ default: 'public' }, '"default"'],
    [{ rules: { what: 'docs' } }, 'list'],
    [{ rules: null }, 'list'],
    [{ rules: ['docs'] }, 'rule 1'],
    [{ rules: [{ what: 'docs' }] }, 'rule 1 "who"'],
    [{ rules: [{ what: 'docs', who: 'github' }, { what: 'issue', who: 'nobody' }] }, 'rule 2 "what"'],
    [{ rules: [{ what: [], who: 'nobody' }] }, 'at least one'],
    [{ rules: [{ who: 'nobody' }] }, 'needs "what" or "path"'],
    [{ rules: [{ path: '/', who: 'nobody' }] }, '"path"'],
    [{ rules: [{ path: 5, who: 'nobody' }] }, '"path"'],
    ...['a/{b,c}/**', '!a/**', 'a\\b', 'a/../b', 'a//b'].map((path): [unknown, string] => [{ rules: [{ path, who: 'nobody' }] }, 'wildcards']),
    [{ rules: [{ what: 'issues', path: 'a/**', who: 'nobody' }] }, 'only with docs and files'],
    [{ rules: [{ what: 'docs', whom: 'x', who: 'nobody' }] }, 'unknown key "whom"'],
  ])('rejects %j', (access, message) => {
    expect(() => parseSiteAccess(access)).toThrow(message);
  });

  it('stops on broken YAML only when it holds access rules', () => {
    expect(() => parseSiteAccessFromConfig('access:\n  rules: [\n')).toThrow('config.yaml');
    expect(() => parseSiteAccessFromConfig('{access: {default: nobody, rules: [}}')).toThrow('config.yaml');
    expect(parseSiteAccessFromConfig('title: [\n')).toBeNull();
    expect(() => parseSiteAccessFromConfig('- access:\n    default: nobody\n')).toThrow('mapping');
    expect(parseSiteAccessFromConfig('just text')).toBeNull();
    expect(parseSiteAccessFromConfig(null)).toBeNull();
  });
});

describe('config from GitHub', () => {
  const load = (text: string) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ content: btoa(text), encoding: 'base64' })));
    return loadConfig({ owner: 'acme', repo: text.length.toString(), branch: 'main' } as Parameters<typeof loadConfig>[0]);
  };
  afterEach(() => vi.unstubAllGlobals());

  it('stops on access rules it can\'t read, and only on those', async () => {
    await expect(load('access:\n  rules: [\n')).rejects.toThrow('config.yaml');
    await expect(load('access:\n  default: staff\n')).rejects.toThrow('"default"');
    expect((await load('title: [\n')).title).toBe(DEFAULT_CONFIG.title);
    expect((await load(EXAMPLE)).title).toBe('Demo');
  });
});

describe('deciding', () => {
  const policy = parseSiteAccessFromConfig(EXAMPLE)!;

  it('lets the last matching rule win', () => {
    expect(resolveSiteAudience(policy, 'docs', 'content/open.md')).toBe('everyone');
    expect(resolveSiteAudience(policy, 'docs', 'content/internal/plan.md')).toBe('collaborators');
    expect(resolveSiteAudience(policy, 'files', 'content/internal/data.csv')).toBe('collaborators');
    expect(resolveSiteAudience(policy, 'files', 'src/app.ts')).toBe('github');
    expect(resolveSiteAudience(policy, 'issues')).toBe('collaborators');
  });

  it.each([
    ['docs/**/guide.md', 'docs/guide.md', true],
    ['docs/**/guide.md', 'docs/a/b/guide.md', true],
    ['docs/**/guide.md', 'docs/private-guide.md', false],
    ['**/guide.md', 'guide.md', true],
    ['**/guide.md', 'my-guide.md', false],
    ['docs/team**/guide.md', 'docs/team-a/b/guide.md', true],
    ['docs/team**/guide.md', 'docs/team-privateguide.md', false],
    ['docs/**', 'docs/a/b.md', true],
  ])('%s covers %s: %s', (path, file, covered) => {
    const audience = resolveSiteAudience({ default: 'nobody', rules: [{ path, who: 'everyone' }] }, 'docs', file);
    expect(audience).toBe(covered ? 'everyone' : 'nobody');
  });

  it.each<[SiteAudience, boolean, boolean, boolean]>([
    // audience, stranger to a private repository, GitHub reader, collaborator
    ['everyone', true, true, true],
    ['github', false, true, true],
    ['collaborators', false, false, true],
    ['nobody', false, false, false],
  ])('%s', (audience, stranger, reader, collaborator) => {
    expect(canSee(audience, { canReadOnGitHub: false })).toBe(stranger);
    expect(canSee(audience, { canReadOnGitHub: true })).toBe(reader);
    expect(canSee(audience, { canReadOnGitHub: true, isCollaborator: true })).toBe(collaborator);
  });
});

describe('manifest', () => {
  it('withholds labeled non-Markdown files even with an everyone policy', async () => {
    const raw = '---\naccess: restricted\n---\nsecret text\n';
    const data = repoData(false, {
      structuralFiles: { '.github/workflows/secret.yml': raw },
      tree: [folder('.github'), folder('.github/workflows'), blob('.github/workflows/secret.yml')],
    });
    const manifest = await build(data, { configRaw: 'access: { default: everyone }' });
    expect(manifest.structuralFiles).toBeUndefined();
    expect(manifest.tree).toEqual([]);
  });

  it('leaves restricted content and its names out of a public repository', async () => {
    const manifest = await build(repoData(false));
    const json = JSON.stringify(manifest);
    for (const hidden of [SECRET, 'secret-branch', 'internal', 'issues/7', 'collaborators']) {
      expect(json).not.toContain(hidden);
    }
    expect(Object.keys(manifest.authoredContent)).toEqual(['content/open.md']);
    expect(manifest.tree.map(item => item.path)).toEqual(['content', 'content/open.md', 'src', 'src/app.ts', 'README.md']);
    expect(manifest.releases).toHaveLength(1);
    expect(manifest.repoMetadata?.name).toBe('demo');
    expect(manifest.structuralFiles).toBeDefined();
    expect(manifest.configRaw).toBe('title: Demo # keep me\n');
    expect(warnings()).toContain('left out: 1 file, issues, pull-requests, commits, branches.');
  });

  it.each([['private', true], ['unknown', null]] as const)('keeps only what is open to everyone in a %s repository', async (_name, isPrivate) => {
    const manifest = await build(repoData(isPrivate));
    expect(Object.keys(manifest.authoredContent)).toEqual(['content/open.md']);
    expect(manifest.readme).toBe('# Demo\n');
    expect(manifest.releases).toHaveLength(1);
    expect(manifest.tree.map(item => item.path)).toEqual(['content', 'content/open.md', 'README.md']);
    expect(manifest.repoMetadata).toBeUndefined();
    expect(manifest.structuralFiles).toBeUndefined();
    expect(manifest.structuredNodeMapRaw).toBeUndefined();
    expect(manifest.contentModel).toBeUndefined();
    expect(warnings()).toContain('content/open.md');
    expect(warnings().includes('Can\'t tell')).toBe(isPrivate === null);
  });

  it('takes the caller\'s word on whether the repository is public', async () => {
    expect((await build(repoData(null), { repositoryIsPublic: true })).structuralFiles).toBeDefined();
    expect((await build(repoData(false), { repositoryIsPublic: false })).structuralFiles).toBeUndefined();
  });

  it('applies the rules to augmented GitHub data', async () => {
    const local = repoData(null, { issues: [], pullRequests: [], commits: [], branches: [], releases: [] });
    const manifest = await build(local, { augmentFrom: sourceOf(repoData(false)) });
    expect(JSON.stringify(manifest)).not.toContain(SECRET);
    expect(manifest.structuralFiles).toBeDefined();
    expect(manifest.releases).toHaveLength(1);
  });

  it('drops nodemap entries and folders that show only hidden files', async () => {
    const nodemapRaw = [
      'nodes:',
      '  - { id: plan, title: Secret plan, file: docs/plan.md }',
      '  - { id: both, files: [docs/plan.md, docs/guide.md] }',
      '  - { id: none, files: [docs/plan.md] }',
      '  - { id: open-glob, glob: "docs/*.md" }',
      '  - { id: hidden-glob, glob: "vault/**" }',
      '  - { id: hidden-dir, directory: vault/ }',
      '  - { id: open-dir, directory: docs }',
      '  - { id: broken }',
      '  - text',
    ].join('\n');
    const data = repoData(false, {
      nodemapRaw,
      nodemapFiles: { 'docs/plan.md': '# Plan', 'docs/guide.md': '# Guide', 'vault/key.md': '# Key' },
      nodemapDirs: { docs: [blob('docs/plan.md'), blob('docs/guide.md')], vault: [blob('vault/key.md')] },
    });
    const configRaw = withRules(['rules:', '  - { path: docs/plan.md, who: nobody }', '  - { path: vault/, who: nobody }']);
    const manifest = await build(data, { configRaw });
    expect(manifest.nodemapRaw).not.toMatch(/Secret plan|vault|hidden|none|broken/);
    expect(manifest.nodemapRaw).toMatch(/both[\s\S]*open-glob[\s\S]*open-dir/);
    expect(Object.keys(manifest.nodemapFiles!)).toEqual(['docs/guide.md']);
    expect(manifest.nodemapDirs).toEqual({ docs: [blob('docs/guide.md')] });

    for (const unreadable of ['nodes: [', 'text']) {
      expect((await build({ ...data, nodemapRaw: unreadable }, { configRaw })).nodemapRaw).toBeUndefined();
    }
  });

  it.each([
    ['access: internal\n', false],
    ['access: partner-only\n', false],
    ['access: [restricted]\n', false],
    ['access: { labels: [pii] }\n', false],
    ['access: restricted\nbroken: [\n', false],
    ['  access: restricted\n  broken: [\n', false],
    ['nested: { access: restricted\n', false],
    ['access: { classification: public, visibility: [private] }\n', false],
    ['access: { classification: public, labels: { a: b } }\n', false],
    ['access: { classification: public, labels: pii }\n', false],
    ['access: { classification: public, visibility: public }\n', true],
    ['broken: [\n', true],
    ['access: public\n', true],
    ['access:\n', true],
    ['', true],
  ])('document label %j is shown: %s', async (label, shown) => {
    const data = repoData(false, { authoredContent: { 'content/subject.md': doc('subject', 'Text.', label) } });
    const manifest = await build(data);
    expect('content/subject.md' in manifest.authoredContent).toBe(shown);
    expect(warnings().includes('content/subject.md: left out')).toBe(!shown);
  });

  it.each([
    ['a workflow too large to fetch', '.github/workflows/big.yml', 'nodes: []', false],
    ['a relocated CODEOWNERS file', 'packages/a/CODEOWNERS', 'nodes: []', false],
    ['a file it names', 'vault/key.ts', 'rules: [{ match: vault/key.ts }]', false],
    ['a folder it names', 'vault/key.ts', 'rules: [{ match: "vault/*" }]', false],
    ['a file it doesn\'t name', 'vault/key.ts', 'nodes: []', true],
  ])('checks the structured node map when a rule hides %s', async (_name, path, structuredNodeMapRaw, kept) => {
    const data = repoData(false, { structuredNodeMapRaw, tree: [blob(path), blob('src/app.ts')] });
    const manifest = await build(data, { configRaw: withRules([`rules: [{ path: ${path}, who: nobody }]`]) });
    expect(manifest.structuredNodeMapRaw !== undefined).toBe(kept);
  });

  it('reads labels whatever the extension, but not a plain YAML file as frontmatter', async () => {
    const manifest = await build(repoData(false, {
      nodemapFiles: { 'docs/a.txt': `---\naccess: partner-only\n---\n${SECRET}`, 'docs/c.txt': `---\naccess: private\n${SECRET}`, 'docs/b.yaml': '---\naccess: { default: x }\n' },
    }));
    expect(Object.keys(manifest.nodemapFiles!)).toEqual(['docs/b.yaml']);
  });

  it('keeps labeled text out of a loaded graph too', async () => {
    const labeled = `---\nid: a\ntitle: a\ncluster: docs\naccess: private\n---\n${SECRET}`;
    const config = { ...DEFAULT_CONFIG, access: { default: 'everyone' as const } };
    const source = sourceOf(repoData(false, {
      readme: labeled, authoredContent: { 'content/a.md': labeled }, issues: [], pullRequests: [], commits: [],
      contentModel: { root: 'content-model', files: { 'teams/a.yaml': 'id: a', 'teams/a.md': labeled } },
    }));
    expect(JSON.stringify((await loadKnowledgeBase(source, config)).graph)).not.toContain(SECRET);
  });

  it.each([['--- ', '---'], ['---', '---\t']])('reads a label between %j and %j', async (open, close) => {
    const text = (label: string) => `${open}\naccess: ${label}\n${close}\n${SECRET}`;
    const nodemapFiles = { 'docs/a.txt': text('private'), 'docs/b.yml': text('private'), 'docs/c.md': text('public') };
    expect(Object.keys((await build(repoData(false, { nodemapFiles }))).nodemapFiles!)).toEqual(['docs/c.md']);
  });

  it('reads a label in the theme file', async () => {
    const data = repoData(false, { themeFileRaw: `---\naccess: private\n---\n${SECRET}`, tree: [blob('content/themes.yaml')] });
    const manifest = await build(data, { configRaw: `${EXAMPLE}theme: { themesFile: content/themes.yaml }\n` });
    expect(manifest.themeFileRaw).toBeUndefined();
    expect(manifest.tree).toEqual([]);
  });

  it('reads a label in frontmatter that is a list', async () => {
    const authoredContent = { 'content/a.md': `---\n- access: restricted\n---\n${SECRET}` };
    expect((await build(repoData(false, { authoredContent }))).authoredContent).toEqual({});
  });

  it('reads a label in frontmatter that is never closed', async () => {
    const manifest = await build(repoData(false, {
      authoredContent: { 'content/a.md': `---\naccess: restricted\n\n${SECRET}`, 'content/b.md': '---\n\nA line above.' },
    }));
    expect(Object.keys(manifest.authoredContent)).toEqual(['content/b.md']);
  });

  it('reads the label of a document in the content model', async () => {
    const contentModel = { root: 'content-model', files: { 'teams/a.yaml': 'id: a', 'teams/a.md': `---\naccess: private\n---\n${SECRET}` } };
    const data = repoData(false, { contentModel, tree: [blob('content-model/teams/a.yaml'), blob('content-model/teams/a.md')] });
    const manifest = await build(data, { configRaw: withRules(['default: everyone']) });
    expect(Object.keys(manifest.contentModel!.files)).toEqual(['teams/a.yaml']);
    expect(manifest.tree).toHaveLength(1);
  });

  it.each(['./content/internal/plan.md', 'content/open/../internal/plan.md', 'content\\internal\\plan.md', 'Content/Internal/Plan.md', '../demo/content/internal/plan.md'])(
    'holds back a hidden file that the nodemap spells %s',
    async path => {
      const data = repoData(false, {
        nodemapRaw: JSON.stringify({ nodes: [{ id: 'x', title: SECRET, file: path }] }),
        nodemapFiles: { [path]: SECRET },
      });
      expect(JSON.stringify(await build(data))).not.toMatch(/PHRASE-THAT|internal|Internal/);
    },
  );

  it.each([['nodemap', 'nodemapRaw'], ['structured-node-map', 'structuredNodeMapRaw']] as const)(
    'leaves out %s text when a rule hides that file, in either spelling',
    async (name, field) => {
      const nodemapRaw = 'nodes:\n  - { id: open, file: content/open.md } # note\n';
      for (const [present, hidden, shown] of [['yaml', 'yaml', false], ['yml', 'yml', false], ['yml', 'yaml', true]]) {
        const data = repoData(false, { nodemapRaw, tree: [blob(`${name}.${present}`), blob('content/open.md')] });
        const manifest = await build(data, { configRaw: withRules(['default: everyone', `rules: [{ path: ${name}.${hidden}, who: nobody }]`]) });
        expect(manifest[field] !== undefined, `${present} with ${hidden} hidden`).toBe(shown);
        if (shown && field === 'nodemapRaw') expect(manifest[field]).toBe(nodemapRaw);
      }
    },
  );

  it('checks nodemap entries even without a file list', async () => {
    const nodemapRaw = `nodes:\n  - { id: x, title: ${SECRET}, file: content/internal/plan.md }\n  - { id: y, glob: "content/internal/*" }\n`;
    const manifest = await build(repoData(false, { nodemapRaw, tree: [], authoredContent: {} }));
    expect(manifest.nodemapRaw).toBe('nodes: []\n');
  });

  it('filters the copies a nodemap makes of itself, the structured map and the config', async () => {
    const nodemapRaw = `nodes:\n  - { id: x, title: ${SECRET}, file: content/internal/plan.md }\n  - { id: y, file: nodemap.yaml }\n`;
    const structuredNodeMapRaw = `nodes: [] # ${SECRET}\n`;
    const manifest = await build(repoData(false, {
      nodemapRaw,
      structuredNodeMapRaw,
      structuralFiles: { 'content/internal/CODEOWNERS': SECRET },
      nodemapFiles: { 'nodemap.yaml': nodemapRaw, 'structured-node-map.yaml': structuredNodeMapRaw, 'content/config.yaml': EXAMPLE },
    }));
    expect(JSON.stringify(manifest)).not.toMatch(/PHRASE-THAT|internal|collaborators/);
    expect(manifest.nodemapFiles).toEqual({ 'nodemap.yaml': manifest.nodemapRaw, 'content/config.yaml': manifest.configRaw });
  });

  it.each(['nodemap.yaml', 'structured-node-map.yaml', 'content/config.yaml'])(
    'ships no unfiltered copy of %s as the theme file, the README or in the content model',
    async path => {
      const configRaw = `${EXAMPLE}theme: { themesFile: ${path} }\n`;
      const nodemapRaw = `themes: {}\nnodes:\n  - { id: x, title: ${SECRET}, file: content/internal/plan.md }\n`;
      const structuredNodeMapRaw = `themes: {}\nnodes: [{ id: x, title: ${SECRET}, file: content/internal/plan.md }]\n`;
      const copy = { 'nodemap.yaml': nodemapRaw, 'structured-node-map.yaml': structuredNodeMapRaw }[path] ?? configRaw;
      const manifest = await build(repoData(false, {
        nodemapRaw, structuredNodeMapRaw, themeFileRaw: copy, readme: copy, contentModel: { root: 'model', files: { 'a.yaml': copy } },
      }), { configRaw });
      expect(JSON.stringify(manifest)).not.toMatch(/PHRASE-THAT|internal|collaborators/);
      expect(manifest.themeFileRaw !== undefined).toBe(path !== 'structured-node-map.yaml');
      expect(manifest.readme).toBe(manifest.themeFileRaw ?? null);
    },
  );

  it.each([
    ['content/**/internal/**', false], ['[content/open.md, "**/inter*/*"]', false], ['content/**', true], ['other/**', true],
  ])('keeps a structured map with the glob %s: %s', async (glob, kept) => {
    const yamlGlob = glob.startsWith('[') ? glob : `"${glob}"`;
    const structuredNodeMapRaw = `rules:\n  - { type: Plan, glob: ${yamlGlob} }\n`;
    const manifest = await build(repoData(false, { structuredNodeMapRaw, structuralFiles: {}, tree: [blob('content/open.md'), blob('content/internal/plan.md')] }));
    expect(manifest.structuredNodeMapRaw).toBe(kept ? structuredNodeMapRaw : undefined);
  });

  it('ships no rules in a map that copies the config', async () => {
    const configRaw = `${EXAMPLE}nodes: []\n`;
    const manifest = await build(repoData(false, { nodemapRaw: configRaw, structuredNodeMapRaw: configRaw, structuralFiles: {}, tree: [], authoredContent: {} }), { configRaw });
    expect(manifest.nodemapRaw).toBe(manifest.configRaw);
    expect(manifest.structuredNodeMapRaw).toBe(manifest.configRaw);

    const hidden = `${EXAMPLE}nodes: [{ id: x, title: ${SECRET}, file: content/internal/plan.md }]\n`;
    expect((await build(repoData(false, { nodemapRaw: hidden }), { configRaw: hidden })).nodemapRaw).not.toMatch(/PHRASE-THAT|internal/);
  });

  it.each([['nodemap', 'nodemapRaw'], ['structured-node-map', 'structuredNodeMapRaw']] as const)(
    'reads a label in %s',
    async (name, field) => {
      const raw = `---\naccess: private\n---\nnodes: [] # ${SECRET}\n`;
      for (const tree of [[], [blob(`${name}.yml`)]]) {
        const manifest = await build(repoData(false, { [field]: raw, tree }), { configRaw: withRules(['default: everyone']) });
        expect(manifest[field]).toBeUndefined();
        expect(manifest.tree).toEqual([]);
      }
      expect(warnings()).toContain(`${name}.yml: left out because of its access label`);
    },
  );

  it.each(['secret\nplan.md', 'secret\u2028plan.md', 'deep\n/plan.md'])('hides %j in a hidden folder', async name => {
    const path = `content/internal/${name}`;
    const manifest = await build(repoData(false, { authoredContent: { [path]: SECRET }, tree: [blob(path)] }));
    expect(manifest.authoredContent).toEqual({});
    expect(manifest.tree).toEqual([]);
  });

  it('names no hidden folder that a visible path only passes through', async () => {
    const data = repoData(false, { nodemapFiles: { 'content/internal/../open.md': '# Open' } });
    expect((await build(data)).tree.map(item => item.path)).not.toContain('content/internal');
  });

  it('ignores files a nodemap entry excludes', async () => {
    const nodemapRaw = `nodes:\n  - { id: x, title: ${SECRET}, glob: "content/**", exclude: [content/open.md] }\n`;
    expect((await build(repoData(false, { nodemapRaw }))).nodemapRaw).toBe('nodes: []\n');
  });

  it('names no hidden file in the content origins', async () => {
    const contentOrigins = { 'content/open.md': 'local', 'content/internal/plan.md': 'local', 'README.md': 'local' } as const;
    expect((await build(repoData(false, { contentOrigins }))).contentOrigins)
      .toEqual({ 'content/open.md': 'local', 'README.md': 'local' });
  });

  it('keeps no other copy of a dropped nodemap entry', async () => {
    const nodemapRaw = `shared: &x { id: x, title: ${SECRET}, file: content/internal/plan.md }\nnodes:\n  - *x\n  - { id: y, file: content/open.md }\n`;
    const manifest = await build(repoData(false, { nodemapRaw }));
    expect(yaml.parse(manifest.nodemapRaw!)).toEqual({ nodes: [{ id: 'y', file: 'content/open.md' }] });
  });

  it('reads both spellings of a moved file in the nodemap', () => {
    const entries = [
      { id: 'a', file: 'old/open.md' }, { id: 'b', file: 'content/open.md' }, { id: 'c', glob: 'old/*.md' }, { id: 'd', directory: 'old' },
      { id: 'e', file: 'old/internal/plan.md' }, { id: 'f', glob: 'old/internal/*' }, { id: 'g', directory: 'old/internal' },
    ];
    const { data } = applySiteAccess(
      repoData(false, { nodemapRaw: yaml.stringify({ nodes: entries }) }), parseSiteAccess(yaml.parse(EXAMPLE).access)!,
      { canReadOnGitHub: true }, { pathMappings: [{ from: 'content', to: 'old' }] },
    );
    expect(yaml.parse(data.nodemapRaw!).nodes.map((entry: { id: string }) => entry.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('drops exclusions that only name hidden files', async () => {
    const nodemapRaw = 'nodes:\n  - { id: x, glob: "**/*.md", exclude: [content/internal/plan.md, README.md] }\n';
    const manifest = await build(repoData(false, { nodemapRaw }));
    expect(yaml.parse(manifest.nodemapRaw!)).toEqual({ nodes: [{ id: 'x', glob: '**/*.md', exclude: ['README.md'] }] });
  });

  it('holds back a hidden file that a folder listing spells differently', async () => {
    const manifest = await build(repoData(false, {
      nodemapRaw: 'nodes:\n  - { id: x, directory: Content/Internal }\n',
      nodemapDirs: { 'Content/Internal': [blob('Content/Internal/plan.md')] },
    }));
    expect(manifest.nodemapDirs).toEqual({});
    expect(manifest.nodemapRaw).toBe('nodes: []\n');
  });

  it('leaves out the theme file when a rule hides it, or its path isn\'t known', async () => {
    const theme = (path: string) => `${EXAMPLE}theme: { themesFile: ${path} }\n`;
    const data = repoData(false, { themeFileRaw: 'themes: {}' });
    expect((await build(data, { configRaw: theme('content/themes.yaml') })).themeFileRaw).toBe('themes: {}');
    expect((await build(data, { configRaw: theme('content/internal/themes.yaml') })).themeFileRaw).toBeUndefined();
    expect((await build(data)).themeFileRaw).toBeUndefined();
  });

  it('keeps a listed folder that has something visible in it', async () => {
    const data = repoData(false, {
      tree: [folder('src/nested'), blob('src/nested/open.ts'), folder('src/vault'), blob('src/vault/key.ts')],
      nodemapDirs: { src: [folder('src/nested'), folder('src/vault')] },
    });
    const manifest = await build(data, { configRaw: withRules(['rules: [{ path: src/vault/, who: nobody }]']) });
    expect(manifest.nodemapDirs).toEqual({ src: [folder('src/nested')] });
  });

  it('changes nothing without rules, or with includeWithheld', async () => {
    const configRaw = 'title: Demo\naccess:\n  redactionBoundary: withhold\n';
    const plain = await build(repoData(true), { configRaw });
    expect(plain.configRaw).toBe(configRaw);
    expect(plain.issues).toHaveLength(1);
    expect(plain.tree).toHaveLength(7);
    const all = await build(repoData(true), { includeWithheld: true });
    expect(all.configRaw).toBe(EXAMPLE);
    expect(all.pullRequests).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('fails instead of building with a rule it can\'t read', async () => {
    await expect(build(repoData(false), { configRaw: withRules(['rules: [{ what: issues, who: staff }]']) })).rejects.toThrow('rule 1 "who"');
  });
});

describe('graph', () => {
  const config = { ...DEFAULT_CONFIG, access: parseSiteAccessFromConfig(EXAMPLE)! };
  const ids = async (readerIsCollaborator?: boolean) => {
    const source = sourceOf(repoData(false, {
      nodemapRaw: 'nodes:\n  - { id: internal, glob: "content/internal/*.md" }\n',
      nodemapFiles: { 'content/internal/plan.md': SECRET },
      pathMappingTree: [blob('content/internal/plan.md')],
      listFiles: async () => ['content/internal/plan.md'],
    }));
    const { graph } = await loadKnowledgeBase(source, config, undefined, readerIsCollaborator === undefined ? {} : { readerIsCollaborator });
    return graph.nodes.map(node => node.id);
  };

  it('hides collaborator content by default and shows it to a collaborator', async () => {
    const stranger = await ids();
    expect(stranger).toContain('open');
    expect(stranger.some(id => /plan|issue-7|pr-8|internal/.test(id))).toBe(false);

    const collaborator = await ids(true);
    expect(collaborator).toEqual(expect.arrayContaining(['open', 'plan', 'issue-7', 'pr-8']));
  });

  it('lists no hidden file when the source shows no tree', async () => {
    const source = sourceOf(repoData(false, {
      tree: [],
      authoredContent: {},
      nodemapRaw: 'nodes:\n  - { id: all, glob: "content/**", each: file }\n',
      nodemapFiles: { 'content/open.md': '# Open' },
      pathMappingTree: [blob('content/open.md'), blob('content/internal/plan.md')],
      listFiles: async () => ['content/open.md', 'content/internal/plan.md'],
    }));
    const { graph } = await loadKnowledgeBase(source, config);
    expect(JSON.stringify(graph)).toContain('content/open.md');
    expect(JSON.stringify(graph)).not.toContain('internal');
  });

  it('works in the config-first form', async () => {
    const graph = await loadKnowledgeBase(config, { source: sourceOf(repoData(false)), readerIsCollaborator: true });
    expect(graph.nodes.some(node => node.id === 'issue-7')).toBe(true);
  });

  it('renders a filtered manifest with no trace of what was left out', async () => {
    const manifest = await build(repoData(false));
    const { graph } = await loadKnowledgeBase(new ManifestSource(manifest, DEFAULT_CONFIG), DEFAULT_CONFIG);
    expect(JSON.stringify(graph)).not.toMatch(/PHRASE-THAT|issue-7|secret-branch|internal\/plan/);
  });
});
