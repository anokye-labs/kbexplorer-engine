/**
 * A document's access label must have the same effect on every path to the
 * browser: the plain provider, the rich-Markdown provider, a nodemap entry, and
 * the manifest that is bundled into the site.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_CONFIG } from '../default-config';
import { loadKnowledgeBase } from '../loader';
import { loadNodeMap } from '../nodemap';
import { buildManifest } from '../sources/build-manifest';
import { FileSystemSource } from '../sources/filesystem-source';
import { ManifestSource } from '../sources/manifest-source';

const PHRASE = 'PHRASE-THAT-MUST-NOT-SHIP';

const doc = (id: string, frontmatter: string, body: string) =>
  `---\nid: ${id}\ntitle: ${id}\ncluster: docs\n${frontmatter}---\n\n${body}\n`;

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe('graph: display does not change whether a document is withheld', () => {
  const cases: Array<[string, boolean]> = [
    ['access: confidential\n', true],
    ['access: { classification: confidential }\n', true],
    ['access:\n  classification: confidential\n', true],
    ['access: private\n', true],
    ['access: { visibility: private }\n', true],
    ['access: partner-only\n', false],
    // The rich-Markdown package loses keys after an unindented list; the label
    // must still be found.
    ['tags:\n- x\n- y\naccess: confidential\n', true],
    ['access: internal\n', false],
    ['', false],
  ];

  it.each(cases)('%j → withheld: %s', async (frontmatter, withheld) => {
    for (const display of ['', 'display: rich-markdown\n']) {
      const source = new FileSystemSource('/unused', {
        repo: 'acme/demo',
        includeFileTree: false,
        tree: [{ path: 'content/subject.md', type: 'blob' }],
        readFile: async (path) => (path === 'content/subject.md' ? doc('subject', display + frontmatter, PHRASE) : null),
      });
      const { graph } = await loadKnowledgeBase(source, DEFAULT_CONFIG);
      expect(graph.nodes.some((n) => n.id === 'subject'), display || 'plain').toBe(!withheld);
    }
  });
});

describe('every way a file can reach the page', () => {
  const secret = (access = 'restricted') => `---\naccess: ${access}\ncluster: secret-project\n---\n\n${PHRASE}\n`;
  const files: Record<string, string> = {
    'README.md': secret(),
    'content/hidden.md': doc('hidden', 'access: restricted\n', PHRASE).replace('cluster: docs', 'cluster: secret-project'),
    'docs/secret.txt': secret(),
    'docs/open.md': 'Open text.\n',
    'nodemap.yaml': 'nodes:\n  - { id: merged, title: Merged, files: [docs/secret.txt, docs/open.md] }\n',
    'content-model/_schema/conventions.yaml': 'kinds:\n  skill:\n    path: skills\n    companionExt: .md\n',
    'content-model/skills/demo.yaml': 'name: Demo\n',
    'content-model/skills/demo.md': secret(),
  };
  const source = () => new FileSystemSource('/unused', {
    repo: 'acme/demo',
    tree: Object.keys(files).map((path) => ({ path, type: 'blob' as const })),
    readFile: async (path) => files[path] ?? null,
  });

  it('keeps restricted text out of the graph and the manifest', async () => {
    const { graph } = await loadKnowledgeBase(source(), DEFAULT_CONFIG);
    expect(JSON.stringify(graph)).not.toContain(PHRASE);
    expect(graph.nodes.some((n) => n.id === 'readme')).toBe(false);
    expect(graph.clusters.map((c) => c.id)).not.toContain('secret-project');

    const manifest = await buildManifest(source());
    expect(JSON.stringify(manifest)).not.toContain(PHRASE);
    expect(Object.keys(manifest.contentModel?.files ?? {})).toContain('skills/demo.yaml');
  });

  it('keeps a withheld file out of a direct loadNodeMap call', async () => {
    const nodes = await loadNodeMap(files['nodemap.yaml']!, async (path) => files[path] ?? null);
    expect(nodes.map((n) => n.id)).toEqual(['merged']);
    expect(JSON.stringify(nodes)).not.toContain(PHRASE);
  });

  it('leaves out a content-model file whose name is also an Object method', async () => {
    const real = source();
    const data = await real.getRepoData();
    vi.spyOn(real, 'getRepoData').mockResolvedValue({
      ...data,
      readme: null,
      authoredContent: {},
      nodemapFiles: {},
      contentModel: { root: 'content-model', files: { constructor: secret() } },
    });
    const manifest = await buildManifest(real);
    expect(JSON.stringify(manifest)).not.toContain(PHRASE);
  });

  it('names a merged node after the first file it shows', async () => {
    const { graph } = await loadKnowledgeBase(source(), DEFAULT_CONFIG);
    const merged = graph.nodes.find((n) => n.id === 'merged');
    expect(merged?.rawContent).toContain('Open text.');
    expect(merged?.source).toMatchObject({ path: 'docs/open.md' });
  });
});

describe('manifest: withheld documents are left out (#65)', () => {
  let root: string;
  const files: Record<string, string> = {
    'content/open.md': doc('open', '', 'Public text.'),
    'content/plain.md': doc('plain', 'access: { classification: restricted }\n', PHRASE),
    'content/rich.md': doc('rich', 'display: rich-markdown\naccess: confidential\n', PHRASE),
    'content/private.md': doc('private', 'access: private\n', PHRASE),
    'docs/mapped.md': doc('mapped', 'access: restricted\n', PHRASE),
    'docs/shown.md': '# Shown\n',
    'content/partner.md': doc('partner', 'access: partner-only\n', 'Custom label.'),
    '.github/runbook.md': doc('runbook', 'access: restricted\n', PHRASE),
    'README.md': '# Readme\n',
    'nodemap.yaml': [
      'nodes:',
      '  - { id: one, title: One, file: docs/mapped.md }',
      '  - { id: many, glob: "docs/*.md", each: file }',
      '  - { id: dir, directory: docs }',
    ].join('\n'),
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'kbe-withheld-'));
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  const source = () => new FileSystemSource(root, { repo: 'acme/demo' });

  it('ships neither the text nor the file names', async () => {
    const manifest = await buildManifest(source());
    const { nodemapRaw, ...shipped } = manifest;
    const json = JSON.stringify(shipped);

    expect(json).not.toContain(PHRASE);
    for (const name of ['plain.md', 'rich.md', 'private.md', 'mapped.md', 'runbook.md']) {
      expect(json).not.toContain(name);
    }
    expect(nodemapRaw).toBe(files['nodemap.yaml']);
    expect(Object.keys(manifest.authoredContent)).toEqual(['content/open.md', 'content/partner.md']);
    expect(manifest.nodemapFiles).toEqual({ 'docs/shown.md': '# Shown\n' });
    expect(manifest.readme).toBe('# Readme\n');
    expect(warn).toHaveBeenCalledWith('[kbexplorer] Left 5 access-restricted files out of the manifest.');
  });

  it('names no withheld document in the content origins', async () => {
    const manifest = await buildManifest(new FileSystemSource(root));
    expect(Object.keys(manifest.contentOrigins!).sort()).toEqual(['README.md', 'content/open.md', 'content/partner.md']);
  });

  it('leaves out a restricted README', async () => {
    const readme = doc('readme', 'access: restricted\n', PHRASE);
    const restricted = new FileSystemSource('/unused', {
      tree: [{ path: 'README.md', type: 'blob' }],
      readFile: async (path) => (path === 'README.md' ? readme : null),
    });
    const manifest = await buildManifest(restricted);
    expect(manifest.readme).toBeNull();
    expect(manifest.tree).toEqual([]);
  });

  it('keeps them with includeWithheld, and the graph still hides them', async () => {
    const manifest = await buildManifest(source(), { includeWithheld: true });
    expect(manifest.authoredContent['content/plain.md']).toContain(PHRASE);
    expect(manifest.nodemapFiles?.['docs/mapped.md']).toContain(PHRASE);

    const { graph } = await loadKnowledgeBase(new ManifestSource(manifest, DEFAULT_CONFIG), DEFAULT_CONFIG);
    expect(graph.nodes.some((n) => n.id === 'open')).toBe(true);
    const text = graph.nodes.map((n) => `${n.content} ${n.rawContent}`).join(' ');
    expect(text).not.toContain(PHRASE);
  });

  it('does not change a manifest without withheld documents', async () => {
    const plain = new FileSystemSource('/unused', {
      tree: [{ path: 'content/open.md', type: 'blob' }],
      readFile: async (path) => (path === 'content/open.md' ? files[path]! : null),
    });
    const options = { generatedAt: '2024-01-01T00:00:00.000Z' };
    expect(await buildManifest(plain, options)).toEqual(await buildManifest(plain, { ...options, includeWithheld: true }));
    expect(warn).not.toHaveBeenCalled();
  });
});
