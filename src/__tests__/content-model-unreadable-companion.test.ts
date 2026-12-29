import { describe, expect, it } from 'vitest';
import { buildManifest } from '../sources/build-manifest';
import { ManifestSource } from '../sources/manifest-source';
import { DEFAULT_CONFIG } from '../default-config';
import type { RepoData, RepoSource } from '../sources/repo-data';

const ROOT = 'content-model';
const PRIVATE_YAML = `${ROOT}/squads/private.yaml`;
const PRIVATE_COMPANION = `${ROOT}/squads/private.txt`;
const SECRET = 'UNREADABLE-YAML-COMPANION-SECRET';
const conventions = `typeField: "@type"
idField: id
kinds:
  squad:
    path: squads
    orgScoped: false
    companionExt: .txt
`;

const schemaFiles: Record<string, string> = {
  'teamops.yaml': 'identity: { authority: example.test, defaultOrg: acme }\norgs: [{ id: acme, default: true }]\n',
  'schema/conventions.yaml': conventions,
  'schema/edges.yaml': 'edges: []\nderived: []\ndeprecated: []\n',
  'schema/lifecycle.yaml': 'bands: {}\n',
  'index/context.jsonld': '{"@context":{"squad":"kg://example.test/squads/"}}',
  'squads/public.yaml': 'id: public\n"@type": squad\n',
  'squads/public.txt': 'Public companion\n',
  'squads/private.txt': `---\naccess: restricted\n---\n${SECRET}\n`,
  'misc/notes.txt': 'Unrelated content-model text\n',
};

function repoData(): RepoData {
  return {
    repo: 'acme/demo',
    tree: [
      { path: ROOT, type: 'tree' },
      { path: `${ROOT}/squads`, type: 'tree' },
      { path: PRIVATE_YAML, type: 'blob' },
      { path: PRIVATE_COMPANION, type: 'blob' },
      { path: `${ROOT}/squads/public.yaml`, type: 'blob' },
      { path: `${ROOT}/squads/public.txt`, type: 'blob' },
    ],
    authoredContent: {},
    nodemapRaw: null,
    listFiles: async () => [],
    issues: [],
    pullRequests: [],
    commits: [],
    branches: [],
    repoMetadata: null,
    releases: [],
    structuralFiles: {},
    structuredNodeMapRaw: null,
    contentModel: {
      root: ROOT,
      files: schemaFiles,
      listedYamlPaths: ['squads/private.yaml'],
    },
    readme: null,
  } as RepoData;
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

describe('content-model listed YAML paths in snapshots', () => {
  it('omits the restricted companion from a public manifest when its YAML sibling is unreadable', async () => {
    const manifest = await buildManifest(sourceFor(repoData()), { generatedAt: 'fixed' });
    const json = JSON.stringify(manifest);

    expect(json).not.toContain(SECRET);
    expect(json).not.toContain('private.txt');
    expect(manifest.contentModel?.files['squads/public.txt']).toBe(schemaFiles['squads/public.txt']);
    expect(manifest.contentModel?.files['misc/notes.txt']).toBe(schemaFiles['misc/notes.txt']);
  });

  it('omits a restricted companion from a snapshot without a file tree', async () => {
    const data = repoData();
    data.tree = [];
    const manifest = await buildManifest(sourceFor(data), { generatedAt: 'fixed' });

    expect(manifest.tree).toEqual([]);
    expect(JSON.stringify(manifest)).not.toContain(SECRET);
    expect(JSON.stringify(manifest)).not.toContain('private.txt');
  });

  it('retains a readable restricted companion in an opt-in snapshot with the listed YAML metadata', async () => {
    const manifest = await buildManifest(sourceFor(repoData()), { includeWithheld: true, generatedAt: 'fixed' });
    expect(manifest.contentModel?.files['squads/private.txt']).toContain(SECRET);
    expect(manifest.contentModel?.listedYamlPaths).toContain('squads/private.yaml');
    expect(manifest.contentModel?.files['squads/private.yaml']).toBeUndefined();
    expect(manifest.tree).toContainEqual({ path: PRIVATE_COMPANION, type: 'blob' });
  });

  it('preserves the unavailable-path contract through a manifest round trip', async () => {
    const manifest = await buildManifest(sourceFor(repoData()), { includeWithheld: true, generatedAt: 'fixed' });
    const data = await new ManifestSource(manifest, DEFAULT_CONFIG).getRepoData();

    expect(manifest.contentModel?.listedYamlPaths).toContain('squads/private.yaml');
    expect(data.contentModel?.listedYamlPaths).toContain('squads/private.yaml');
    expect(manifest.contentModel?.files['squads/private.txt']).toContain(SECRET);
  });
});
