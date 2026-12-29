import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileSystemSource } from '../sources/filesystem-source';
import { buildManifest } from '../sources/build-manifest';
import { loadKnowledgeBase } from '../loader';
import { DEFAULT_CONFIG } from '../default-config';

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'kbe-fs-source-'));
  await mkdir(join(root, 'content'), { recursive: true });
  await mkdir(join(root, 'content-model'), { recursive: true });
  await mkdir(join(root, '.github'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'junk'), { recursive: true });

  await writeFile(
    join(root, 'content', 'alpha.md'),
    '---\nid: alpha\ntitle: Alpha\nconnections:\n  - to: beta\n    description: leads to beta\n---\n# Alpha\n\nBody.\n',
  );
  await writeFile(
    join(root, 'content', 'beta.md'),
    '---\nid: beta\ntitle: Beta\n---\n# Beta\n\nBody.\n',
  );
  await writeFile(join(root, 'README.md'), '# The Readme\n');
  await writeFile(join(root, 'content-model', 'schema.yaml'), 'kind: schema\n');
  await writeFile(join(root, '.github', 'CODEOWNERS'), '* @owner\n');
  await writeFile(join(root, 'node_modules', 'junk', 'ignore.md'), 'should be ignored');
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('FileSystemSource', () => {
  it('is a read-only RepoSource', () => {
    const source = new FileSystemSource(root);
    expect(source.id).toBe('filesystem');
    expect(source.possibleAffordances).toEqual(['read']);
    expect(typeof source.getRepoData).toBe('function');
  });

  it('produces a normalized RepoData bundle mirroring ManifestSource', async () => {
    const source = new FileSystemSource(root, { repo: 'acme/demo' });
    const data = await source.getRepoData();

    expect(data.repo).toBe('acme/demo');
    // authored markdown under content/
    expect(Object.keys(data.authoredContent).sort()).toEqual(['content/alpha.md', 'content/beta.md']);
    // README captured
    expect(data.readme).toBe('# The Readme\n');
    // structural files captured (.github + CODEOWNERS)
    expect(data.structuralFiles['.github/CODEOWNERS']).toContain('@owner');
    // content-model captured, keyed relative to its root
    expect(data.contentModel?.root).toBe('content-model');
    expect(data.contentModel?.files['schema.yaml']).toBe('kind: schema\n');
    // GitHub-only families are empty (safe no-ops)
    expect(data.issues).toEqual([]);
    expect(data.pullRequests).toEqual([]);
    expect(data.commits).toEqual([]);
    expect(data.nodemapRaw).toBeNull();
  });

  it('walks recursively but skips node_modules/.git/dist', async () => {
    const source = new FileSystemSource(root);
    const data = await source.getRepoData();
    const paths = data.tree.map(t => t.path);
    expect(paths).toContain('content/alpha.md');
    expect(paths.some(p => p.includes('node_modules'))).toBe(false);
  });

  it('supports glob listing via listFiles', async () => {
    const source = new FileSystemSource(root);
    const data = await source.getRepoData();
    const md = await data.listFiles('content/*.md');
    expect(md.sort()).toEqual(['content/alpha.md', 'content/beta.md']);
  });

  it('uses a supplied tree for ingestion, listing, and resources', async () => {
    const tree = [
      { path: 'content', type: 'tree' as const },
      { path: 'content/alpha.md', type: 'blob' as const },
    ];
    const source = new FileSystemSource(root, { repo: 'acme/demo', tree });
    const data = await source.getRepoData();

    expect(data.tree).toEqual(tree);
    expect(Object.keys(data.authoredContent)).toEqual(['content/alpha.md']);
    expect(await data.listFiles('content/*.md')).toEqual(['content/alpha.md']);
    expect((await source.retrieve({ kind: 'file' })).map(file => file.href))
      .toEqual(['file://acme/demo/content/alpha.md']);
    expect(data.readme).toBeNull();
  });

  it('keeps a generated manifest stable when an unrelated disk file is added', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kbe-fs-pinned-'));
    try {
      await writeFile(join(dir, 'first.ts'), 'export const first = 1;');
      const options = { tree: [{ path: 'first.ts', type: 'blob' as const }] };
      const before = await buildManifest(new FileSystemSource(dir, options), { generatedAt: 'fixed' });
      await writeFile(join(dir, 'unrelated.ts'), 'export const unrelated = 1;');
      const after = await buildManifest(new FileSystemSource(dir, options), { generatedAt: 'fixed' });
      expect(after).toEqual(before);
      expect(after.tree).toEqual(options.tree);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('uses supplied reads and directory listings for all snapshot data', async () => {
    const files: Record<string, string> = {
      'content/alpha.md': '# Virtual alpha',
      'content-model/schema.yaml': 'kind: virtual',
      '.github/CODEOWNERS': '* @virtual',
      'README.md': '# Virtual readme',
      'structured-node-map.yaml': 'nodes: []',
      'nodemap.yaml': 'nodes:\n  - id: one\n    file: extra.ts\n  - id: all\n    glob: "src/*.ts"\n    each: file\n  - id: dir\n    directory: src\n',
      'extra.ts': 'export const extra = 1;',
      'src/one.ts': 'export const one = 1;',
      'content/config.yaml': 'theme:\n  themesFile: themes/extra.yaml\n',
      'themes/extra.yaml': 'themes: []',
    };
    const tree = Object.keys(files)
      .filter(path => !['extra.ts', 'nodemap.yaml', 'content/config.yaml', 'themes/extra.yaml'].includes(path))
      .map(path => ({ path, type: 'blob' as const }));
    const directories = [{ path: 'src/one.ts', type: 'blob' as const, size: 21 }];
    const source = new FileSystemSource(join(root, 'nonexistent'), {
      tree,
      readFile: async path => files[path] ?? null,
      listDir: async dir => dir === 'src' ? directories : [],
    });
    const data = await source.getRepoData();

    expect(data.authoredContent).toEqual({ 'content/alpha.md': '# Virtual alpha' });
    expect(data.contentModel?.files).toEqual({ 'schema.yaml': 'kind: virtual' });
    expect(data.structuralFiles).toEqual({ '.github/CODEOWNERS': '* @virtual' });
    expect(data.readme).toBe('# Virtual readme');
    expect(data.structuredNodeMapRaw).toBe('nodes: []');
    expect(data.themeFileRaw).toBe('themes: []');
    expect(data.nodemapFiles).toEqual({ 'extra.ts': files['extra.ts'], 'src/one.ts': files['src/one.ts'] });
    expect(data.nodemapDirs).toEqual({ src: directories });
  });

  it('accepts an empty supplied tree without walking and rejects missing required reads', async () => {
    const empty = new FileSystemSource(join(root, 'nonexistent'), { tree: [], readFile: async () => null });
    expect((await empty.getRepoData()).tree).toEqual([]);
    const missing = new FileSystemSource(root, {
      tree: [{ path: 'content/missing.md', type: 'blob' }],
      readFile: async () => null,
    });
    await expect(missing.getRepoData()).rejects.toThrow('content/missing.md');
    const vanished = new FileSystemSource(root, {
      tree: [{ path: 'content/vanished.md', type: 'blob' }],
      readFile: async () => {
        throw Object.assign(new Error('file disappeared'), { code: 'ENOENT' });
      },
    });
    await expect(vanished.getRepoData()).rejects.toThrow('file disappeared');
  });

  it('fails closed when an initially loaded Markdown file cannot be read', async () => {
    const read = vi.fn(async (path: string) => {
      if ([
        'content/unreadable.md',
        'README.md',
        '.github/guide.md',
        'content-model/guide.md',
        'docs/not-initially-loaded.md',
      ].includes(path)) throw new Error('permission denied');
      return null;
    });
    const source = new FileSystemSource(root, {
      tree: [
        { path: 'content/unreadable.md', type: 'blob' },
        { path: 'README.md', type: 'blob' },
        { path: '.github/guide.md', type: 'blob' },
        { path: 'content-model/guide.md', type: 'blob' },
        { path: 'docs/not-initially-loaded.md', type: 'blob' },
      ],
      includeFileTree: false,
      readFile: read,
    });

    const data = await source.getRepoData();

    expect(data.tree).toEqual([]);
    expect(data.authoredContent).toEqual({});
    expect(data.readme).toBeNull();
    expect(data.structuralFiles).toEqual({});
    expect(data.contentModel).toBeNull();
    expect(data.unavailableNodemapPaths).toEqual([
      'content/unreadable.md',
      'README.md',
      '.github/guide.md',
      'content-model/guide.md',
    ]);
    for (const path of [
      'content/unreadable.md',
      'README.md',
      '.github/guide.md',
      'content-model/guide.md',
    ]) {
      expect(read.mock.calls.filter(([readPath]) => readPath === path)).toHaveLength(1);
    }
    expect(read).not.toHaveBeenCalledWith('docs/not-initially-loaded.md');
  });

  it('does not swallow initial failures for non-Markdown tree files', async () => {
    const source = new FileSystemSource(root, {
      tree: [{ path: 'content-model/schema.yaml', type: 'blob' }],
      readFile: async path => {
        if (path === 'content-model/schema.yaml') throw new Error('permission denied');
        return null;
      },
    });

    await expect(source.getRepoData()).rejects.toThrow('permission denied');
  });

  it('rejects unsafe paths in a supplied tree', async () => {
    for (const path of ['../outside.md', '/outside.md', 'content/../../outside.md', 'content\\outside.md']) {
      const source = new FileSystemSource(root, { tree: [{ path, type: 'blob' }] });
      await expect(source.getRepoData()).rejects.toThrow();
    }
  });

  it('uses the supplied tree for nodemap globs even when the file tree is hidden', async () => {
    const source = new FileSystemSource(root, {
      tree: [{ path: 'content/alpha.md', type: 'blob' }],
      includeFileTree: false,
      readFile: async path => {
        if (path === 'nodemap.yaml') return 'nodes:\n  - id: all\n    glob: "content/*.md"\n    each: file\n';
        if (path === 'content/alpha.md') return '# Alpha';
        return null;
      },
    });
    const data = await source.getRepoData();
    expect(data.tree).toEqual([]);
    expect(data.nodemapFiles).toEqual({ 'content/alpha.md': '# Alpha' });
    expect(await data.listFiles('content/*.md')).toEqual(['content/alpha.md']);
  });

  it('does not fall back to disk for optional reads, and rejects escaping theme paths', async () => {
    const reads: string[] = [];
    const source = new FileSystemSource(root, {
      tree: [],
      readFile: async path => {
        reads.push(path);
        if (path === 'nodemap.yaml') throw new Error('unreadable');
        if (path === 'content/config.yaml') return 'theme:\n  themesFile: ../outside.yaml\n';
        return null;
      },
    });
    const data = await source.getRepoData();
    expect(data.nodemapRaw).toBeNull();
    expect(data.themeFileRaw).toBeNull();
    expect(reads).not.toContain('../outside.yaml');
    expect(data.readme).toBeNull();
  });

  it('exposes read-only file/tree resources', async () => {
    const source = new FileSystemSource(root, { repo: 'acme/demo' });
    const files = await source.retrieve({ kind: 'file' });
    expect(files.length).toBeGreaterThan(0);
    for (const resource of files) {
      expect(resource.affordances).toEqual(['read']);
      expect(resource.href.startsWith('file://acme/demo/')).toBe(true);
    }
    const trees = await source.retrieve({ kind: 'tree' });
    expect(trees.every(t => t.kind === 'tree')).toBe(true);
  });

  it('drives the config-first loadKnowledgeBase into a real graph', async () => {
    const source = new FileSystemSource(root, { repo: 'acme/demo' });
    const config = { ...DEFAULT_CONFIG, source: { owner: 'acme', repo: 'demo', path: 'content', branch: 'main' } };

    const graph = await loadKnowledgeBase(config, { source });

    const ids = graph.nodes.map(n => n.id);
    expect(ids).toContain('alpha');
    expect(ids).toContain('beta');
    // the frontmatter connection alpha → beta became an edge
    expect(graph.edges.some(e => e.from === 'alpha' && e.to === 'beta')).toBe(true);
  });

  it('content-only mode (includeFileTree:false) suppresses the file tree and its nodes', async () => {
    const source = new FileSystemSource(root, { repo: 'acme/demo', includeFileTree: false });
    const data = await source.getRepoData();
    // No tree exposed → FilesProvider is not registered by the loader.
    expect(data.tree).toEqual([]);
    // authored content is unaffected.
    expect(Object.keys(data.authoredContent).sort()).toEqual(['content/alpha.md', 'content/beta.md']);

    const config = { ...DEFAULT_CONFIG, source: { owner: 'acme', repo: 'demo', path: 'content', branch: 'main' } };
    const graph = await loadKnowledgeBase(config, { source });
    const ids = graph.nodes.map(n => n.id);
    // Authored content is present …
    expect(ids).toContain('alpha');
    expect(ids).toContain('beta');
    // … but the FilesProvider file-tree scaffolding (repo-root / dir- / file-)
    // is gone. Other provider entities (structural, readme, content-model) stay.
    expect(ids).not.toContain('repo-root');
    expect(ids.some(id => id.startsWith('dir-') || id.startsWith('file-'))).toBe(false);
  });

  it('resolves mapped nodemap files and directories when the file tree is hidden', async () => {
    const mappedRoot = await mkdtemp(join(tmpdir(), 'kbe-fs-hidden-mapped-'));
    try {
      await mkdir(join(mappedRoot, 'archive', 'docs'), { recursive: true });
      await writeFile(join(mappedRoot, 'archive', 'guide.ts'), 'export const guide = true;\n');
      await writeFile(join(mappedRoot, 'archive', 'docs', 'reference.ts'), 'export const reference = true;\n');
      await writeFile(
        join(mappedRoot, 'nodemap.yaml'),
        'nodes:\n  - id: mapped-guide\n    file: content/guide.ts\n  - id: mapped-docs\n    directory: content/docs/\n',
      );

      const source = new FileSystemSource(mappedRoot, { repo: 'acme/demo', includeFileTree: false });
      const config = {
        ...DEFAULT_CONFIG,
        source: { owner: 'acme', repo: 'demo', path: 'content', branch: 'main' },
      };
      const graph = await loadKnowledgeBase(config, {
        source,
        pathMappings: [{ from: 'archive', to: 'content' }],
      });

      const sourceData = await source.getRepoData({ pathMappings: [{ from: 'archive', to: 'content' }] });
      expect(sourceData.tree).toEqual([]);
      expect(sourceData.pathMappingTree?.map(item => item.path)).toContain('archive/guide.ts');
      const mappedGuide = graph.nodes.find(node => node.id === 'mapped-guide');
      const mappedDocs = graph.nodes.find(node => node.id === 'mapped-docs');
      expect(mappedGuide?.source).toEqual({ type: 'file', path: 'archive/guide.ts' });
      expect(mappedDocs?.source).toEqual({ type: 'file', path: 'archive/docs/' });
      expect(mappedDocs?.rawContent).toContain('reference.ts');
      expect(graph.nodes.some(node => node.id.startsWith('file-') || node.id.startsWith('dir-'))).toBe(false);
    } finally {
      await rm(mappedRoot, { recursive: true, force: true });
    }
  });

  it('root-scan mode (contentPath:"") treats top-level *.md as authored content', async () => {
    const rootScanDir = await mkdtemp(join(tmpdir(), 'kbe-fs-rootscan-'));
    try {
      await writeFile(join(rootScanDir, 'labeled.md'), '---\nid: labeled\ntitle: Labeled\ncluster: core\nidentity: "kg://person/jane-doe"\naccess: "internal"\n---\nBody.\n');
      await writeFile(join(rootScanDir, 'plain.md'), '---\nid: plain\ntitle: Plain\ncluster: core\n---\nBody.\n');
      await writeFile(join(rootScanDir, 'README.md'), '# Readme\n');

      const source = new FileSystemSource(rootScanDir, { repo: 'acme/demo', contentPath: '', includeFileTree: false });
      const data = await source.getRepoData();
      // Top-level *.md become authored content; README.md stays the readme.
      expect(Object.keys(data.authoredContent).sort()).toEqual(['labeled.md', 'plain.md']);
      expect(data.readme).toBe('# Readme\n');

      const config = { ...DEFAULT_CONFIG, source: { owner: 'acme', repo: 'demo', path: '', branch: 'main' } };
      const graph = await loadKnowledgeBase(config, { source });
      const labeled = graph.nodes.find(n => n.id === 'labeled');
      const plain = graph.nodes.find(n => n.id === 'plain');
      expect(labeled?.identity).toBe('kg://person/jane-doe');
      expect(labeled?.access).toEqual({ classification: 'internal' });
      // plain keeps the synthesized identity (CLI strips it downstream).
      expect(plain?.identity).toBe('urn:content:plain');
      expect(plain?.access).toBeUndefined();
    } finally {
      await rm(rootScanDir, { recursive: true, force: true });
    }
  });
});
