import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubApiSource } from '../github-api-source';
import { buildManifest } from '../build-manifest';

const repo = { owner: 'acme', repo: 'restricted-model', branch: 'main', path: 'content' };
const secret = 'PARTIAL-GITHUB-CONTENT-MODEL-COMPANION';
const tree = [
  { path: 'content-model', type: 'tree' },
  { path: 'content-model/squads', type: 'tree' },
  { path: 'content-model/schema', type: 'tree' },
  { path: 'content-model/index', type: 'tree' },
  { path: 'content-model/teamops.yaml', type: 'blob', size: 52 },
  { path: 'content-model/schema/conventions.yaml', type: 'blob', size: 80 },
  { path: 'content-model/index/context.jsonld', type: 'blob', size: 45 },
  { path: 'content-model/squads/private.yaml', type: 'blob', size: 24 },
  { path: 'content-model/squads/private.txt', type: 'blob', size: 52 },
];
const files: Record<string, string> = {
  'content-model/teamops.yaml': 'identity: { authority: example.test, defaultOrg: acme }\n',
  'content-model/schema/conventions.yaml': 'kinds:\n  squad:\n    path: squads\n    companionExt: .txt\n',
  'content-model/index/context.jsonld': '{"@context":{"squad":"kg://example.test/squads/"}}',
  'content-model/squads/private.txt': `---\naccess: restricted\n---\n${secret}\n`,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => vi.unstubAllGlobals());

describe('GitHubApiSource partial content-model reads', () => {
  it('tracks listed-but-unreadable YAML through public and opt-in manifests', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/git/trees/')) return jsonResponse({ tree, truncated: false });
      if (url.includes('/contents/')) {
        const encodedPath = /\/contents\/(.+?)\?/.exec(url)?.[1] ?? '';
        const path = decodeURIComponent(encodedPath);
        if (path === 'content-model/squads/private.yaml') return jsonResponse({ message: 'Forbidden' }, 403);
        const content = files[path];
        if (content === undefined) return jsonResponse({ message: 'Not Found' }, 404);
        return jsonResponse({
          path,
          content: Buffer.from(content, 'utf8').toString('base64'),
          encoding: 'base64',
        });
      }
      if (url.includes('/issues?') || url.includes('/pulls?') ||
        url.includes('/commits?') || url.includes('/branches?') || url.includes('/releases?')) {
        return jsonResponse([]);
      }
      if (url.includes('/languages')) return jsonResponse({});
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return jsonResponse({
          name: repo.repo,
          description: '',
          html_url: '',
          homepage: '',
          default_branch: 'main',
          stargazers_count: 0,
          forks_count: 0,
          private: false,
          topics: [],
          language: 'YAML',
          owner: { login: 'acme', avatar_url: '' },
        });
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const source = new GitHubApiSource(repo, 'standard');
    const data = await source.getRepoData();
    expect(data.contentModel?.listedYamlPaths).toContain('squads/private.yaml');
    expect(data.contentModel?.listedYamlPaths).not.toContain('teamops.yaml');
    expect(data.contentModel?.files['squads/private.yaml']).toBeUndefined();
    expect(data.contentModel?.files['teamops.yaml']).toBeDefined();
    expect(data.contentModel?.files['squads/private.txt']).toContain(secret);

    const publicManifest = await buildManifest(source, { generatedAt: 'fixed' });
    expect(JSON.stringify(publicManifest)).not.toContain(secret);
    expect(JSON.stringify(publicManifest)).not.toContain('private.txt');

    const optInManifest = await buildManifest(source, { includeWithheld: true, generatedAt: 'fixed' });
    expect(optInManifest.contentModel?.listedYamlPaths).toContain('squads/private.yaml');
    expect(optInManifest.contentModel?.files['squads/private.txt']).toContain(secret);
    expect(optInManifest.tree).toContainEqual(expect.objectContaining({
      path: 'content-model/squads/private.txt',
      type: 'blob',
    }));
  });
});
