/**
 * GitHubApiSource parity test (anokye-labs/kbexplorer-engine#23): proves the
 * remote acquisition path reaches the same field-completeness as
 * `FileSystemSource` (see `build-manifest-golden.test.ts`) for the fields the
 * old `scripts/generate-manifest.js` used to emit — `nodemapRaw`/
 * `nodemapFiles`/`nodemapDirs`, `themeFileRaw`, `branches`, `repoMetadata` —
 * plus the commits-fetch-limit bump (30 -> 50).
 *
 * Unlike the local golden test (a committed fixture directory + a captured
 * snapshot from the real template script), there is no live GitHub API to
 * record against for CI. Instead this stubs `fetch` with an inline, in-memory
 * GitHub API fixture (same style as `github-client.test.ts`) representing a
 * small repo whose shape mirrors `fixtures/manifest-repo`: a `nodemap.yaml`
 * with `file`/`glob`+`each:file`/`directory` entries, a `config.yaml` with a
 * `theme.themesFile`, branches, and repo metadata — then asserts
 * `buildManifest()` over a `GitHubApiSource` populates every new field with
 * the expected shape, and that the commits request is capped at 50.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GitHubApiSource } from '../github-api-source';
import { buildManifest } from '../build-manifest';
import { loadKnowledgeBase } from '../../loader';
import { DEFAULT_CONFIG } from '../../default-config';

const source = { owner: 'acme', repo: 'gh-manifest-repo', branch: 'main', path: 'content' };

// ── Inline GitHub-API fixture (mirrors fixtures/manifest-repo's shape) ────
const treeFixture = {
  tree: [
    { path: '.github', type: 'tree' },
    { path: '.github/CODEOWNERS', type: 'blob', size: 11 },
    { path: 'content', type: 'tree' },
    { path: 'content/config.yaml', type: 'blob', size: 74 },
    { path: 'content/alpha.md', type: 'blob', size: 66 },
    { path: 'content/beta.md', type: 'blob', size: 62 },
    { path: 'packages/app/content/gamma.md', type: 'blob', size: 55 },
    { path: 'packages/app/src/main.ts', type: 'blob', size: 20 },
    { path: 'packages/app/src/target.ts', type: 'blob', size: 22 },
    { path: 'content/themes', type: 'tree' },
    { path: 'content/themes/extra.yaml', type: 'blob', size: 82 },
    { path: 'content-model', type: 'tree' },
    { path: 'content-model/entities', type: 'tree' },
    { path: 'content-model/entities/thing.yaml', type: 'blob', size: 25 },
    { path: 'content-model/schema.yaml', type: 'blob', size: 24 },
    { path: 'nodemap.yaml', type: 'blob', size: 165 },
    { path: 'README.md', type: 'blob', size: 23 },
  ],
};

const fileContents: Record<string, string> = {
  'content/config.yaml': 'clusters:\n  core:\n    name: Core\n    color: \'#000000\'\ntheme:\n  themesFile: content/themes/extra.yaml\n',
  'content/alpha.md': '---\nid: alpha\ntitle: Alpha\ncluster: core\n---\n# Alpha\n\nBody alpha.\n',
  'content/beta.md': '---\nid: beta\ntitle: Beta\ncluster: core\n---\n# Beta\n\nBody beta.\n',
  'packages/app/content/gamma.md': '---\nid: gamma\ntitle: Gamma\ncluster: core\n---\n# Gamma\n\nBody gamma.\n',
  'packages/app/src/main.ts': 'export default 1;\n',
  'packages/app/src/target.ts': 'export default 2;\n',
  'content/themes/extra.yaml': 'themes:\n  midnight:\n    displayName: Midnight\n    brand:\n      primary: \'#101020\'\n',
  'content-model/entities/thing.yaml': 'kind: entity\nid: thing-1\n',
  'content-model/schema.yaml': 'kind: schema\nname: demo\n',
  'nodemap.yaml': 'nodes:\n  - id: alpha\n    file: content/alpha.md\n  - id: content-files\n    glob: "content/*.md"\n    each: file\n  - id: content-model-dir\n    directory: content-model\n  - id: main\n    file: src/main.ts\n  - id: source-files\n    glob: "src/*.ts"\n    each: file\n',
  'README.md': '# Fixture Repo\n\nHello.\n',
  '.github/CODEOWNERS': '* @octocat\n',
};

const branchesFixture = [{ name: 'main', protected: true }];

const repoFixture = {
  name: 'gh-manifest-repo',
  description: 'A demo repo',
  html_url: 'https://github.com/acme/gh-manifest-repo',
  homepage: 'https://acme.example',
  default_branch: 'main',
  stargazers_count: 42,
  forks_count: 3,
  private: false,
  topics: ['kb', 'demo'],
  language: 'TypeScript',
  owner: { login: 'acme', avatar_url: 'https://x/acme.png' },
};

const languagesFixture = { TypeScript: 200, YAML: 80 };

function base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function mockFetchSuccess(body: unknown) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
    headers: new Map<string, string>(),
  });
}

function mockFetchNotFound() {
  return Promise.resolve({
    ok: false,
    status: 404,
    json: () => Promise.resolve({ message: 'Not Found' }),
    text: () => Promise.resolve('Not Found'),
    headers: new Map<string, string>(),
  });
}

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const requestedUrls: string[] = [];

beforeEach(() => {
  requestedUrls.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: string) => {
    requestedUrls.push(url);

    if (url.includes('/git/trees/')) return mockFetchSuccess(treeFixture);
    if (url.includes('/languages')) return mockFetchSuccess(languagesFixture);
    if (url.includes('/branches')) return mockFetchSuccess(branchesFixture);
    if (url.includes('/issues?')) return mockFetchSuccess([]);
    if (url.includes('/pulls?')) return mockFetchSuccess([]);
    if (url.includes('/commits?')) return mockFetchSuccess([]);
    if (url.includes('/releases?')) return mockFetchSuccess([]);
    if (url.includes('/contents/')) {
      const match = /\/contents\/(.+?)\?/.exec(url);
      const path = match?.[1] ? decodeURIComponent(match[1]) : '';
      const content = fileContents[path];
      if (content === undefined) return mockFetchNotFound();
      return mockFetchSuccess({ name: path, path, sha: 'x', content: base64(content), encoding: 'base64' });
    }
    // Bare `/repos/{owner}/{repo}` (repo metadata) — must be checked last since
    // every other pattern above is also a suffix of a `/repos/...` URL.
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return mockFetchSuccess(repoFixture);
    return mockFetchSuccess([]);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GitHubApiSource — parity with FileSystemSource for engine#23 fields', () => {
  it('treats empty responses for nonempty tree entries as unreadable even when already fetched', async () => {
    const emptyPaths = [
      'content/alpha.md',
      '.github/empty.md',
      'content-model/entities/empty.md',
      'README.md',
      'docs/unfetched.md',
    ];
    const tree = [
      ...treeFixture.tree,
      ...emptyPaths.slice(1, 3).map(path => ({ path, type: 'blob', size: 10 })),
      { path: 'docs/unfetched.md', type: 'blob', size: 10 },
      { path: 'content/zero.md', type: 'blob', size: 0 },
      { path: 'content/unknown.md', type: 'blob' },
    ];
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/git/trees/')) return mockFetchSuccess({ tree });
      if (url.includes('/contents/nodemap.yaml?')) {
        return mockFetchSuccess({ content: base64('nodes:\n  - id: alpha\n    file: content/alpha.md\n  - id: docs\n    directory: docs\n'), encoding: 'base64' });
      }
      if ([...emptyPaths, 'content/zero.md', 'content/unknown.md'].some(path => url.includes(`/contents/${path}?`))) {
        return mockFetchSuccess({ content: '', encoding: 'base64' });
      }
      return respond(url);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const apiSource = new GitHubApiSource(source, 'standard');

    const data = await apiSource.getRepoData();
    expect(new Set(data.unavailableNodemapPaths)).toEqual(new Set(emptyPaths));
    expect(data.nodemapFiles?.['content/alpha.md']).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not read 5 Markdown files'));

    const manifest = await buildManifest(apiSource, { includeWithheld: true });
    for (const path of emptyPaths) expect(JSON.stringify(manifest.tree)).not.toContain(path);
    expect(manifest.nodemapDirs?.docs).toEqual([]);
    expect(manifest.authoredContent['content/alpha.md']).toBeUndefined();
    expect(manifest.structuralFiles?.['.github/empty.md']).toBeUndefined();
    expect(manifest.contentModel?.files['entities/empty.md']).toBeUndefined();
    expect(manifest.readme).toBeNull();
    expect(manifest.authoredContent['content/zero.md']).toBe('');
    expect(manifest.authoredContent['content/unknown.md']).toBe('');
  });

  it('acquires authored Markdown under a relocated configured contentPath', async () => {
    const apiSource = new GitHubApiSource({ ...source, path: 'docs' }, 'standard');
    const data = await apiSource.getRepoData({
      pathMappings: [{ from: 'packages/app/content', to: 'docs' }],
    });

    expect(data.authoredContent['packages/app/content/gamma.md']).toBe(fileContents['packages/app/content/gamma.md']);
    expect(requestedUrls.some(url => url.includes('/contents/packages/app/content/gamma.md?'))).toBe(true);
  });

  it('collects mapped logical nodemap file and glob entries from physical tree paths', async () => {
    const apiSource = new GitHubApiSource(source, 'standard');
    const data = await apiSource.getRepoData({
      pathMappings: [{ from: 'packages/app/src', to: 'src' }],
    });

    expect(data.nodemapFiles).toMatchObject({
      'packages/app/src/main.ts': fileContents['packages/app/src/main.ts'],
      'packages/app/src/target.ts': fileContents['packages/app/src/target.ts'],
    });
    await expect(data.listFiles?.('packages/app/src/*.ts')).resolves.toEqual([
      'packages/app/src/main.ts',
      'packages/app/src/target.ts',
    ]);
  });

  it('reuses directory Markdown reads during access inspection', async () => {
    const previous = fileContents['nodemap.yaml']!;
    fileContents['nodemap.yaml'] = 'nodes:\n  - id: docs\n    directory: docs/\n';
    const path = 'docs/physical.md';
    let reads = 0;
    const respond = fetchMock.getMockImplementation()!;
    try {
      fetchMock.mockImplementation((url: string) => {
        if (url.includes('/git/trees/')) {
          return mockFetchSuccess({
            tree: [...treeFixture.tree, { path, type: 'blob', size: 12 }],
          });
        }
        if (url.includes(`/contents/${path}?`)) {
          reads += 1;
          return reads === 1
            ? mockFetchSuccess({ content: base64('# Public'), encoding: 'base64' })
            : mockFetchNotFound();
        }
        return respond(url);
      });

      const data = await new GitHubApiSource(source, 'standard').getRepoData();

      expect(reads).toBe(1);
      expect(data.nodemapDirs?.['docs/']).toContainEqual({ path, type: 'blob', size: 12 });
      expect(data.unavailableNodemapPaths).toBeUndefined();
    } finally {
      fileContents['nodemap.yaml'] = previous;
    }
  });

  it('reuses mapped directory access decisions without dropping withheld bodies or unreadable paths', async () => {
    const previous = fileContents['nodemap.yaml']!;
    const saved: Record<string, string | undefined> = {};
    const paths = [
      'packages/app/docs/public.md',
      'packages/app/docs/private.md',
      'packages/app/docs/unreadable.md',
    ];
    saved['nodemap.yaml'] = previous;
    saved[paths[0]!] = fileContents[paths[0]!];
    saved[paths[1]!] = fileContents[paths[1]!];
    fileContents['nodemap.yaml'] = 'nodes:\n  - id: docs\n    directory: docs/\n';
    fileContents[paths[0]!] = '# Public\n';
    fileContents[paths[1]!] = '---\naccess: restricted\n---\nPrivate body\n';
    const respond = fetchMock.getMockImplementation()!;
    try {
      fetchMock.mockImplementation((url: string) => {
        if (url.includes('/git/trees/')) {
          return mockFetchSuccess({
            tree: [
              ...treeFixture.tree,
              ...paths.map(path => ({ path, type: 'blob', size: 20 })),
            ],
          });
        }
        return respond(url);
      });

      const apiSource = new GitHubApiSource(source, 'standard');
      const data = await apiSource.getRepoData({
        pathMappings: [{ from: 'packages/app/docs', to: 'docs' }],
      });

      expect(requestedUrls.filter(url => url.includes(`/contents/${paths[0]}?`))).toHaveLength(1);
      expect(requestedUrls.filter(url => url.includes(`/contents/${paths[1]}?`))).toHaveLength(2);
      expect(requestedUrls.filter(url => url.includes(`/contents/${paths[2]}?`))).toHaveLength(1);
      expect(data.nodemapFiles?.[paths[1]!]).toBe(fileContents[paths[1]!]);
      expect(data.unavailableNodemapPaths).toContain(paths[2]);
      expect(data.nodemapDirs?.['packages/app/docs/']).toHaveLength(3);
    } finally {
      fileContents['nodemap.yaml'] = saved['nodemap.yaml']!;
      for (const path of paths) {
        const content = saved[path];
        if (content === undefined) delete fileContents[path];
        else fileContents[path] = content;
      }
    }
  });

  it('lists mapped nodemap directories with a trailing slash', async () => {
    const previous = fileContents['nodemap.yaml']!;
    fileContents['nodemap.yaml'] = 'nodes:\n  - id: source-dir\n    directory: src/\n';
    try {
      const apiSource = new GitHubApiSource(source, 'standard');
      const graph = await loadKnowledgeBase(DEFAULT_CONFIG, {
        source: apiSource,
        pathMappings: [{ from: 'packages/app/src', to: 'src' }],
      });
      const directory = graph.nodes.find(node => node.id === 'source-dir');
      expect(directory?.source).toEqual({ type: 'file', path: 'packages/app/src/' });
      expect(directory?.rawContent).toContain('main.ts');
      expect(directory?.rawContent).toContain('target.ts');
    } finally {
      fileContents['nodemap.yaml'] = previous;
    }
  });

  it('populates nodemapRaw/nodemapFiles/nodemapDirs/themeFileRaw/branches/repoMetadata', async () => {
    const apiSource = new GitHubApiSource(source, 'full');
    const manifest = await buildManifest(apiSource, { generatedAt: '2024-01-01T00:00:00.000Z' });

    expect(manifest.nodemapRaw).toBe(fileContents['nodemap.yaml']);
    expect(manifest.nodemapFiles).toEqual({
      'content/alpha.md': fileContents['content/alpha.md'],
      'content/beta.md': fileContents['content/beta.md'],
    });
    expect(manifest.nodemapDirs).toEqual({
      'content-model': [
        { path: 'content-model/entities', type: 'tree' },
        { path: 'content-model/schema.yaml', type: 'blob', size: 24 },
      ],
    });
    expect(manifest.themeFileRaw).toBe(fileContents['content/themes/extra.yaml']);

    expect(manifest.branches).toEqual(branchesFixture);
    expect(manifest.repoMetadata).toEqual({
      name: 'gh-manifest-repo',
      description: 'A demo repo',
      html_url: 'https://github.com/acme/gh-manifest-repo',
      homepage: 'https://acme.example',
      default_branch: 'main',
      stargazers_count: 42,
      forks_count: 3,
      private: false,
      topics: ['kb', 'demo'],
      primary_language: 'TypeScript',
      languages: [{ name: 'TypeScript', size: 200 }, { name: 'YAML', size: 80 }],
      owner: { login: 'acme', avatar_url: 'https://x/acme.png' },
    });
  });

  it('downloads the recursive tree once and derives subtrees from it', async () => {
    const data = await new GitHubApiSource(source, 'full').getRepoData();

    expect(requestedUrls.filter(u => u.includes('/git/trees/'))).toHaveLength(1);
    expect(Object.keys(data.authoredContent)).toEqual(['content/alpha.md', 'content/beta.md']);
    expect(Object.keys(data.contentModel?.files ?? {})).toEqual(['entities/thing.yaml', 'schema.yaml']);
  });

  const listed = (number: number, extra: Record<string, unknown> = {}) => ({
    number, title: `#${number}`, body: null, state: 'open', labels: [], html_url: `https://x/${number}`,
    created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z', ...extra,
  });

  function serveLists(issues: unknown[] | 'fail', pulls: unknown[]) {
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      const response = respond(url);
      if (url.includes('/issues?')) return issues === 'fail' ? mockFetchNotFound() : mockFetchSuccess(issues);
      if (url.includes('/pulls?')) return mockFetchSuccess(pulls);
      return response;
    });
  }

  const listUrls = () => requestedUrls.filter(u => /\/(issues|pulls)\?/.test(u));

  it('takes issues and pull requests from one issues listing, paginated', async () => {
    const page = Array.from({ length: 100 }, (_, i) => listed(i + 2, { pull_request: {} }));
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      const response = respond(url);
      if (!url.includes('/issues?')) return response;
      return mockFetchSuccess(url.endsWith('&page=1') ? page : [listed(1)]);
    });

    const data = await new GitHubApiSource(source, 'standard').getRepoData();

    expect(data.issues.map(i => i.number)).toEqual([1]);
    expect(data.pullRequests).toHaveLength(100);
    expect(data.pullRequests[0]).toMatchObject({ number: 2, body: '' });
    expect(listUrls()).toHaveLength(2);
    expect(listUrls().every(u => u.includes('/issues?'))).toBe(true);
  });

  it('asks /pulls when the issues listing contains no pull requests', async () => {
    serveLists([listed(1)], [listed(2)]);

    const data = await new GitHubApiSource(source, 'standard').getRepoData();

    expect(data.issues.map(i => i.number)).toEqual([1]);
    expect(data.pullRequests.map(p => p.number)).toEqual([2]);
  });

  it('still loads pull requests when the issues listing fails', async () => {
    serveLists('fail', [listed(2)]);

    const data = await new GitHubApiSource(source, 'standard').getRepoData();

    expect(data.issues).toEqual([]);
    expect(data.pullRequests.map(p => p.number)).toEqual([2]);
    expect(listUrls()).toHaveLength(2);
  });

  it('keeps the summary preset free of pull requests', async () => {
    serveLists([listed(1), listed(2, { pull_request: {} })], [listed(3)]);

    const data = await new GitHubApiSource(source, 'summary').getRepoData();

    expect(data.issues.map(i => i.number)).toEqual([1]);
    expect(data.pullRequests).toEqual([]);
    expect(listUrls()).toHaveLength(1);
  });

  it('reuses both cached lists without another request', async () => {
    serveLists([listed(1), listed(2, { pull_request: {} })], []);
    const entries = new Map<string, unknown>();
    const cache = {
      get: <T>(key: string) => entries.get(key) as T | undefined,
      set: <T>(key: string, value: T) => { entries.set(key, value); },
    };
    await new GitHubApiSource(source, 'standard', undefined, cache).getRepoData();
    requestedUrls.length = 0;

    const data = await new GitHubApiSource(source, 'standard', undefined, cache).getRepoData();

    expect(data.pullRequests.map(p => p.number)).toEqual([2]);
    expect(listUrls()).toEqual([]);
  });

  it('requests the lists without waiting for the config', async () => {
    const respond = fetchMock.getMockImplementation()!;
    let releaseConfig = () => {};
    const gate = new Promise<void>(resolve => { releaseConfig = resolve; });
    fetchMock.mockImplementation((url: string) =>
      url.includes('/config.yaml') ? gate.then(() => respond(url)) : respond(url));

    const load = new GitHubApiSource(source, 'standard').getRepoData();
    try {
      await vi.waitFor(() => {
        for (const path of ['/issues?', '/git/trees/', '/releases?', '/branches?', '/README.md']) {
          expect(requestedUrls.some(u => u.includes(path))).toBe(true);
        }
      });
    } finally {
      releaseConfig();
      await load;
    }
  });

  it('requests the tree and structural files without waiting for issues', async () => {
    const respond = fetchMock.getMockImplementation()!;
    let releaseIssues = () => {};
    const gate = new Promise<void>(resolve => { releaseIssues = resolve; });
    fetchMock.mockImplementation((url: string) =>
      url.includes('/issues?') ? gate.then(() => respond(url)) : respond(url));

    const load = new GitHubApiSource(source, 'standard').getRepoData();
    try {
      await vi.waitFor(() => {
        for (const path of ['/git/trees/', '/.github/CODEOWNERS']) {
          expect(requestedUrls.some(u => u.includes(path))).toBe(true);
        }
      });
    } finally {
      releaseIssues();
      await load;
    }
  });

  it('retries the tree for subtrees when the first tree request fails', async () => {
    const respond = fetchMock.getMockImplementation()!;
    let failed = false;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/git/trees/') && !failed) {
        failed = true;
        return mockFetchNotFound();
      }
      return respond(url);
    });

    const data = await new GitHubApiSource(source, 'standard').getRepoData();

    expect(data.tree).toEqual([]);
    expect(Object.keys(data.authoredContent)).toEqual(['content/alpha.md', 'content/beta.md']);
    expect(data.contentModel).not.toBeNull();
  });

  it.each([
    ['skips the structured node map absent from a complete tree', false, [], null],
    ['probes for the structured node map when the tree is truncated', true, ['.yaml', '.yml'], null],
  ])('%s', async (_name, truncated, probes, expected) => {
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      const response = respond(url);
      return url.includes('/git/trees/') ? mockFetchSuccess({ ...treeFixture, truncated }) : response;
    });

    const data = await new GitHubApiSource(source, 'standard').getRepoData();

    expect(data.structuredNodeMapRaw).toBe(expected);
    expect(requestedUrls.filter(u => u.includes('/structured-node-map')).map(u => /\.ya?ml/.exec(u)![0])).toEqual(probes);
  });

  it('fetches only the structured node map file that the tree lists', async () => {
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      const response = respond(url);
      if (url.includes('/git/trees/')) {
        return mockFetchSuccess({ truncated: false, tree: [...treeFixture.tree, { path: 'structured-node-map.yml', type: 'blob' }] });
      }
      return url.includes('/structured-node-map.yml')
        ? mockFetchSuccess({ content: base64('nodes: []'), encoding: 'base64' })
        : response;
    });

    const data = await new GitHubApiSource(source, 'standard').getRepoData();

    expect(data.structuredNodeMapRaw).toBe('nodes: []');
    expect(requestedUrls.filter(u => u.includes('/structured-node-map'))).toEqual([expect.stringContaining('.yml?')]);
  });

  it('finds a branch-specific structured node map with a shared cache', async () => {
    const entries = new Map<string, unknown>();
    const cache = {
      get: <T>(key: string) => entries.get(key) as T | undefined,
      set: <T>(key: string, value: T) => { entries.set(key, value); },
    };
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      const response = respond(url);
      if (url.includes('/git/trees/')) {
        const tree = url.includes('/trees/feature?')
          ? [...treeFixture.tree, { path: 'structured-node-map.yml', type: 'blob' }]
          : treeFixture.tree;
        return mockFetchSuccess({ tree, truncated: false });
      }
      return url.includes('/structured-node-map.yml?ref=feature')
        ? mockFetchSuccess({ content: base64('nodes: []'), encoding: 'base64' })
        : response;
    });

    const main = await new GitHubApiSource(source, 'standard', undefined, cache).getRepoData();
    const feature = await new GitHubApiSource({ ...source, branch: 'feature' }, 'standard', undefined, cache).getRepoData();

    expect(main.structuredNodeMapRaw).toBeNull();
    expect(feature.structuredNodeMapRaw).toBe('nodes: []');
    expect(requestedUrls.filter(u => u.includes('/git/trees/'))).toHaveLength(2);
    expect(requestedUrls.filter(u => u.includes('/structured-node-map'))).toEqual([
      expect.stringContaining('/structured-node-map.yml?ref=feature'),
    ]);
  });

  it('requests commits capped at 50 (bumped from the old 30)', async () => {
    const apiSource = new GitHubApiSource(source, 'full');
    await apiSource.getRepoData();

    const commitsUrl = requestedUrls.find(u => u.includes('/commits?'));
    expect(commitsUrl).toBeDefined();
    expect(commitsUrl).toContain('per_page=50');
    expect(commitsUrl).not.toContain('per_page=30');
  });
});
