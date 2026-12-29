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
import { buildManifest } from '../sources/build-manifest';
import { FileSystemSource } from '../sources/filesystem-source';
import { ManifestSource } from '../sources/manifest-source';
import { validateGraph } from '../validate-graph';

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
    ['access: top-secret\n', true],
    ['access: [restricted]\n', true],
    ['access: &a {classification: top-secret, self: *a}\n', true],
    ['access: &none null\n', false],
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

describe('manifest: withheld documents are left out (#65)', () => {
  let root: string;
  const files: Record<string, string> = {
    'content/open.md': doc('open', '', 'Public text.'),
    'content/plain.md': doc('plain', 'access: { classification: restricted }\n', PHRASE),
    'content/rich.md': doc('rich', 'display: rich-markdown\naccess: confidential\n', PHRASE),
    'content/custom.md': doc('custom', 'access: private\n', PHRASE),
    'docs/mapped.md': doc('mapped', 'access: restricted\n', PHRASE),
    'docs/shown.md': '# Shown\n',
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
    for (const name of ['plain.md', 'rich.md', 'custom.md', 'mapped.md', 'runbook.md']) {
      expect(json).not.toContain(name);
    }
    expect(nodemapRaw).toBe(files['nodemap.yaml']);
    expect(Object.keys(manifest.authoredContent)).toEqual(['content/open.md']);
    expect(manifest.nodemapFiles).toEqual({ 'docs/shown.md': '# Shown\n' });
    expect(manifest.readme).toBe('# Readme\n');
    expect(warn).toHaveBeenCalledWith('[kbexplorer] Left 5 access-restricted files out of the manifest.');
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

  it.each(['mmd', 'mmmd', 'MMD'])('withholds structural .%s Markdown', async (extension) => {
    const path = `.github/secret.${extension}`;
    const openPath = `.github/open.${extension}`;
    const contents: Record<string, string> = {
      [path]: doc('secret', 'access: restricted\n', PHRASE),
      [openPath]: doc('visible', 'access: public\n', 'PUBLIC-STRUCTURAL-DOCUMENT'),
    };
    const source = new FileSystemSource('/unused', {
      tree: [path, openPath].map(item => ({ path: item, type: 'blob' as const })),
      readFile: async item => contents[item] ?? null,
    });
    const manifest = await buildManifest(source);
    expect(manifest.tree.map(item => item.path)).toEqual([openPath]);
    expect(manifest.structuralFiles?.[path]).toBeUndefined();
    expect(manifest.structuralFiles?.[openPath]).toBe(contents[openPath]);
    const privateManifest = await buildManifest(source, { includeWithheld: true });
    for (const input of [source, new ManifestSource(privateManifest, DEFAULT_CONFIG)]) {
      const { graph } = await loadKnowledgeBase(input, DEFAULT_CONFIG);
      expect(JSON.stringify(graph)).not.toContain(PHRASE);
      expect(JSON.stringify(graph)).toContain('PUBLIC-STRUCTURAL-DOCUMENT');
    }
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

  it('can validate references to withheld files using an unpublished manifest', async () => {
    const docs: Record<string, string> = {
      'content/open.md': '---\nid: open\n---\n[Secret](secret)\n',
      'content/secret.md': '---\nid: secret\naccess: restricted\n---\nSecret\n',
      'nodemap.yaml': 'nodes:\n  - id: secret-file\n    file: content/secret.md\n',
    };
    const input = new FileSystemSource('/unused', {
      tree: Object.keys(docs).map(path => ({ path, type: 'blob' as const })),
      readFile: async path => docs[path] ?? null,
    });
    const published = await buildManifest(input);
    const analysis = await buildManifest(input, { includeWithheld: true });
    expect(validateGraph(published).findings.map(f => f.rule)).toEqual(expect.arrayContaining([
      'broken-inline-link', 'missing-nodemap-path',
    ]));
    expect(validateGraph(analysis).errorCount).toBe(0);
    expect(analysis.authoredContent['content/secret.md']).toBe(docs['content/secret.md']);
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
