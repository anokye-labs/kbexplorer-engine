import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadKnowledgeBase, toLogicalPath, type PathMapping } from '../index';
import type { GHTreeItem } from '../github-types';
import type { RepoData, RepoSource } from '../sources/repo-data';
import { loadFixtureSource } from '../content-model/__tests__/fixtures';
import { planPathMapping } from '../path-mapping';
import { FileSystemSource } from '../sources/filesystem-source';
import { globToRegex } from '../glob';

const app = 'packages/app/';
const mappings: PathMapping[] = [
  { from: `${app}src`, to: 'src' },
  { from: `${app}public`, to: 'public' },
  { from: `${app}canvas.html`, to: 'canvas.html' },
];

const movedPaths = [
  'canvas.html',
  'public/config.json',
  'src/App.tsx',
  'src/main.tsx',
  'src/notes.md',
  'src/helper.js',
  'src/engine/graph.ts',
  'src/views/reading/View.tsx',
];
const fixedPaths = ['content/architecture.md', 'package.json', 'scripts/build.ts', 'vite.config.ts'];

const blob = (path: string): GHTreeItem => ({ path, type: 'blob', mode: '', sha: '', url: '' });

/** The same repository before (`prefix === ''`) and after moving the app under `prefix`. */
function fixture(prefix = '', spelling = prefix): RepoData {
  const at = (path: string) => `${prefix}${path}`;
  const tree = [...fixedPaths, ...movedPaths.map(at)].sort((a, b) => a.localeCompare(b)).map(blob);
  if (prefix) tree.push(blob('packages/app/package.json'));
  return {
    repo: 'template',
    tree,
    authoredContent: {
      'content/architecture.md': `---
id: architecture
---
Uses \`${spelling}src/App.tsx\` and \`${spelling}src/engine/graph.ts\`.
See [the view](../${spelling}src/views/reading/View.tsx).`,
    },
    nodemapRaw: `nodes:
  - id: entry
    file: ${at('src/main.tsx')}
    connections: imports
  - id: app
    file: ${at('src/App.tsx')}
  - id: notes
    file: ${at('src/notes.md')}
  - id: script
    file: ${at('src/helper.js')}
  - id: multi
    file: ${at('src/main.tsx')}
    connections:
      - to: file-${at('src/App.tsx')}
        type: imports
      - to: file-${at('src/App.tsx')}
        type: references
  - id: engine
    directory: ${at('src/engine')}
`,
    nodemapFiles: {
      [at('src/main.tsx')]: "import App from './App';",
      [at('src/App.tsx')]: 'export default 1;',
      [at('src/notes.md')]: '# Notes\\n\\nDocument.',
      [at('src/helper.js')]: 'export const helper = true;',
    },
    nodemapDirs: { [at('src/engine')]: [{ path: at('src/engine/graph.ts'), type: 'blob' }] },
    listFiles: async () => [],
    issues: [], pullRequests: [], commits: [], branches: [], repoMetadata: null, releases: [],
    structuralFiles: { [at('src/tools/action.yml')]: 'name: Tool' },
    structuredNodeMapRaw: null,
    contentModel: null,
    readme: `Start at [main](${spelling}src/main.tsx). See \`${spelling}src/engine\`.`,
  };
}

const sourceOf = (data: RepoData) => ({ id: 'test', getRepoData: async () => data }) as unknown as RepoSource;
const load = (data: RepoData, pathMappings?: PathMapping[]) =>
  loadKnowledgeBase(DEFAULT_CONFIG, { source: sourceOf(data), ...(pathMappings ? { pathMappings } : {}) });

type Graph = Awaited<ReturnType<typeof load>>;

/** Everything a consumer sees except the physical source locations. */
const logicalView = (graph: Graph) => ({
  nodes: graph.nodes
    // packages/app/package.json is new in the relocated repository and has no legacy counterpart.
    .filter(n => !n.id.includes('packages'))
    .map(({ source: _source, connections, ...node }) => ({
      ...node,
      connections: connections.filter(c => !c.to.includes('packages')),
    }))
    .sort((a, b) => a.id.localeCompare(b.id)),
  edges: graph.edges
    .filter(e => !e.from.includes('packages') && !e.to.includes('packages'))
    .map(e => `${e.from} ${e.type} ${e.to} ${e.description}`)
    .sort(),
});

describe('pathMappings', () => {
  it('discovers and maps structural files under relocated .github paths', async () => {
    const physical = 'packages/app/.github/settings.json';
    const mapPath = 'structured-node-map.yaml';
    const source = new FileSystemSource('.', {
      repo: 'template',
      tree: [blob(physical), blob(mapPath)],
      readFile: async path => {
        if (path === physical) return '{"name":"Moved config"}';
        if (path === mapPath) {
          return `rules:
  - glob: ${physical}
    type: RepositorySettings
    entityType: relocated-settings
    titleFrom: name`;
        }
        return null;
      },
    });
    const graph = await loadKnowledgeBase(DEFAULT_CONFIG, {
      source,
      pathMappings: [{ from: 'packages/app/.github', to: '.github' }],
    });
    const node = graph.nodes.find(candidate => candidate.entityType === 'relocated-settings');

    expect(node?.title).toBe('Moved config');
    expect(node?.id).toBe('gh-config-github-settings-json');
    expect(node?.source).toEqual({ type: 'structured', entityType: 'relocated-settings', ref: physical });
  });

  it('uses logical nodemap paths for imports, glob IDs, and default titles', async () => {
    const physicalMain = 'packages/app/old-main.ts';
    const physicalTarget = 'packages/app/target.ts';
    const data = {
      ...fixture(),
      tree: [blob(physicalMain), blob(physicalTarget)],
      authoredContent: {},
      nodemapRaw: `nodes:
  - id: entry
    file: ${physicalMain}
    connections: imports
  - id: target
    file: ${physicalTarget}
  - id: each
    glob: packages/app/*.ts
    each: file`,
      nodemapFiles: {
        [physicalMain]: "import target from './target';",
        [physicalTarget]: 'export default 1;',
      },
      listFiles: async () => [physicalMain, physicalTarget],
      readme: null,
    };
    const graph = await load(data, [
      { from: physicalMain, to: 'src/main.ts' },
      { from: physicalTarget, to: 'src/target.ts' },
    ]);

    expect(graph.nodes.find(node => node.id === 'each-main')?.title).toBe('main');
    expect(graph.nodes.find(node => node.id === 'each-target')?.title).toBe('target');
    expect(graph.nodes.find(node => node.id === 'entry')?.connections)
      .toContainEqual(expect.objectContaining({ to: 'target', type: 'references' }));
    expect(graph.nodes.find(node => node.id === 'entry')?.source)
      .toEqual({ type: 'file', path: physicalMain });
  });

  it('resolves logical nodemap file, glob, and directory paths against physical inventory', async () => {
    const physicalMain = `${app}src/main.ts`;
    const physicalTarget = `${app}src/target.ts`;
    const physicalDirectory = `${app}src`;
    let listedPattern = '';
    const data = {
      ...fixture(),
      tree: [blob(physicalMain), blob(physicalTarget)],
      authoredContent: {},
      nodemapRaw: `nodes:
  - id: main
    file: src/main.ts
  - id: each
    glob: src/*.ts
    each: file
  - id: source
    directory: src`,
      nodemapFiles: {
        [physicalMain]: 'export default 1;',
        [physicalTarget]: 'export default 2;',
      },
      nodemapDirs: {
        [physicalDirectory]: [blob(physicalMain), blob(physicalTarget)],
      },
      listFiles: async (pattern: string) => {
        listedPattern = pattern;
        return [physicalMain, physicalTarget];
      },
      readme: null,
    };

    const graph = await load(data, [{ from: `${app}src`, to: 'src' }]);

    expect(listedPattern).toBe('src/*.ts');
    expect(graph.nodes.find(node => node.id === 'main')?.source)
      .toEqual({ type: 'file', path: physicalMain });
    expect(graph.nodes.find(node => node.id === 'source')?.source)
      .toEqual({ type: 'file', path: physicalDirectory });
    expect(graph.nodes.find(node => node.id === 'each-main')?.title).toBe('main');
    expect(graph.nodes.find(node => node.id === 'each-target')?.title).toBe('target');
  });

  it('collects logical nodemap entries from a relocated filesystem tree', async () => {
    const physicalMain = `${app}src/main.ts`;
    const physicalTarget = `${app}src/target.ts`;
    const physicalDirectory = `${app}src`;
    const nodemapPath = 'nodemap.yaml';
    const source = new FileSystemSource('.', {
      repo: 'template',
      tree: [blob(physicalMain), blob(physicalTarget), blob(nodemapPath)],
      readFile: async path => {
        if (path === nodemapPath) {
          return `nodes:
  - id: main
    file: src/main.ts
  - id: each
    glob: src/*.ts
    each: file
  - id: source
    directory: src`;
        }
        if (path === physicalMain) return 'export default 1;';
        if (path === physicalTarget) return 'export default 2;';
        return null;
      },
      listDir: async dir => dir === physicalDirectory
        ? [blob(physicalMain), blob(physicalTarget)]
        : [],
    });

    const graph = await loadKnowledgeBase(DEFAULT_CONFIG, {
      source,
      pathMappings: [{ from: `${app}src`, to: 'src' }],
    });

    expect(graph.nodes.find(node => node.id === 'main')?.source)
      .toEqual({ type: 'file', path: physicalMain });
    expect(graph.nodes.find(node => node.id === 'each-main')?.source)
      .toEqual({ type: 'file', path: physicalMain });
    expect(graph.nodes.find(node => node.id === 'source')?.source)
      .toEqual({ type: 'file', path: physicalDirectory });
  });

  it.each([true, false])(
    'matches logical globs across renamed files (includeFileTree: %s)',
    async includeFileTree => {
      const physicalMain = `${app}old-main.ts`;
      const physicalRoot = `${app}old-root.ts`;
      const nodemap = `nodes:
  - id: prefixed
    glob: src/main*.ts
    each: file
  - id: root
    glob: "*.ts"
    each: file`;
      const source = new FileSystemSource('.', {
        repo: 'template',
        includeFileTree,
        tree: [blob(physicalMain), blob(physicalRoot), blob('nodemap.yaml')],
        readFile: async path => path === 'nodemap.yaml' ? nodemap
          : path === physicalMain || path === physicalRoot ? 'export default 1;' : null,
      });

      const graph = await loadKnowledgeBase(DEFAULT_CONFIG, {
        source,
        pathMappings: [
          { from: physicalMain, to: 'src/main.ts' },
          { from: physicalRoot, to: 'root.ts' },
        ],
      });

      expect(graph.nodes.find(node => node.id === 'prefixed-main')?.source)
        .toEqual({ type: 'file', path: physicalMain });
      expect(graph.nodes.find(node => node.id === 'root-root')?.source)
        .toEqual({ type: 'file', path: physicalRoot });
    },
  );

  it('honours physical and logical glob exclusions for files acquired by other entries', async () => {
    const physical = ['kept', 'secret', 'hidden'].map(name => `${app}src/${name}.ts`);
    const data: RepoData = {
      ...fixture(),
      tree: physical.map(blob),
      authoredContent: {},
      nodemapRaw: `nodes:
  - id: secret
    file: src/secret.ts
  - id: hidden
    file: src/hidden.ts
  - id: each
    glob: src/*.ts
    each: file
    exclude:
      - ${app}src/secret.ts
      - src/hidden.ts`,
      nodemapFiles: Object.fromEntries(physical.map(path => [path, 'export default 1;'])),
      listFiles: async () => physical,
      readme: null,
    };

    const graph = await load(data, [{ from: `${app}src`, to: 'src' }]);

    expect(graph.nodes.filter(node => node.id.startsWith('each-')).map(node => node.id))
      .toEqual(['each-kept']);
  });

  it('titles a directory from its declared entry when only a file is mapped', async () => {
    const physicalMain = `${app}old-main.ts`;
    const data: RepoData = {
      ...fixture(),
      tree: [blob(physicalMain)],
      authoredContent: {},
      nodemapRaw: `nodes:
  - id: source
    directory: src`,
      nodemapFiles: {},
      nodemapDirs: { 'packages/app': [blob(physicalMain)] },
      readme: null,
    };

    const graph = await load(data, [{ from: physicalMain, to: 'src/main.ts' }]);

    expect(graph.nodes.find(node => node.id === 'source')?.title).toBe('src');
  });

  it('resolves imports from the logical source location before the physical one', async () => {
    const physicalMain = `${app}src/main.ts`;
    const physicalLocal = `${app}local.ts`;
    const files = {
      [physicalMain]: "import '../scripts/build';\nimport '../local';",
      [physicalLocal]: 'export default 1;',
      'scripts/build.ts': 'export default 2;',
    };
    const data: RepoData = {
      ...fixture(),
      tree: Object.keys(files).map(blob),
      authoredContent: {},
      nodemapRaw: `nodes:
  - id: main
    file: src/main.ts
    connections: imports
  - id: local
    file: ${physicalLocal}
  - id: build
    file: scripts/build.ts`,
      nodemapFiles: files,
      readme: null,
    };

    const graph = await load(data, [{ from: `${app}src`, to: 'src' }]);

    expect(graph.nodes.find(node => node.id === 'main')?.connections.map(c => c.to))
      .toEqual(['build', 'local']);
  });

  it('matches nodemap globs against logical names, including root-level patterns', async () => {
    const physicalFiles = ['packages/app/old-main.ts', 'packages/app/root-old.ts'];
    const contents = {
      'packages/app/old-main.ts': 'export const main = true;',
      'packages/app/root-old.ts': 'export const root = true;',
    };
    const data = {
      ...fixture(),
      tree: physicalFiles.map(blob),
      authoredContent: {},
      nodemapRaw: `nodes:
  - id: scoped
    glob: src/main*.ts
    each: file
  - id: root
    glob: "*.ts"
    each: file`,
      nodemapFiles: contents,
      nodemapDirs: {},
      listFiles: async (pattern: string) => {
        const regex = globToRegex(pattern);
        return physicalFiles.filter(path => regex.test(path));
      },
      structuralFiles: {},
      readme: null,
    };
    const graph = await load(data, [
      { from: physicalFiles[0]!, to: 'src/main.ts' },
      { from: physicalFiles[1]!, to: 'root-main.ts' },
    ]);

    expect(graph.nodes.find(node => node.id === 'scoped-main')?.source)
      .toEqual({ type: 'file', path: physicalFiles[0] });
    expect(graph.nodes.find(node => node.id === 'root-root-main')?.source)
      .toEqual({ type: 'file', path: physicalFiles[1] });
  });

  it('applies physical glob exclusions even when another entry acquired the file', async () => {
    const secret = `${app}src/secret.ts`;
    const publicFile = `${app}src/public.ts`;
    const physicalFiles = [secret, publicFile];
    const data = {
      ...fixture(),
      tree: physicalFiles.map(blob),
      authoredContent: {},
      nodemapRaw: `nodes:
  - id: single-secret
    file: ${secret}
  - id: listed
    glob: src/*.ts
    each: file
    exclude:
      - ${secret}`,
      nodemapFiles: {
        [secret]: 'export const secret = true;',
        [publicFile]: 'export const publicFile = true;',
      },
      nodemapDirs: {},
      listFiles: async (pattern: string) => {
        const regex = globToRegex(pattern);
        return physicalFiles.filter(path => regex.test(path));
      },
      structuralFiles: {},
      readme: null,
    };
    const graph = await load(data, [{ from: `${app}src`, to: 'src' }]);

    expect(graph.nodes.find(node => node.id === 'single-secret')?.source)
      .toEqual({ type: 'file', path: secret });
    expect(graph.nodes.find(node => node.id === 'listed-public')?.source)
      .toEqual({ type: 'file', path: publicFile });
    expect(graph.nodes.some(node => node.id === 'listed-secret')).toBe(false);
  });

  it('uses the declared logical directory for a synthesized directory title', async () => {
    const physicalFile = 'packages/app/old-main.ts';
    const physicalDirectory = 'packages/app';
    const data = {
      ...fixture(),
      tree: [blob(physicalFile)],
      authoredContent: {},
      nodemapRaw: `nodes:
  - id: source
    directory: src`,
      nodemapFiles: {},
      nodemapDirs: {
        [physicalDirectory]: [blob(physicalFile)],
      },
      listFiles: async () => [],
      structuralFiles: {},
      readme: null,
    };
    const graph = await load(data, [{ from: physicalFile, to: 'src/main.ts' }]);
    const directory = graph.nodes.find(node => node.id === 'source');

    expect(directory?.title).toBe('src');
    expect(directory?.source).toEqual({ type: 'file', path: physicalDirectory });
  });

  it('resolves imports from logical source paths before physical fallback', async () => {
    const movedMain = `${app}src/main.ts`;
    const unchangedBuild = 'scripts/build.ts';
    const data = {
      ...fixture(),
      tree: [blob(movedMain), blob(unchangedBuild)],
      authoredContent: {},
      nodemapRaw: `nodes:
  - id: main
    file: ${movedMain}
    connections: imports
  - id: build
    file: ${unchangedBuild}`,
      nodemapFiles: {
        [movedMain]: "import '../scripts/build';",
        [unchangedBuild]: 'export const build = true;',
      },
      nodemapDirs: {},
      listFiles: async () => [],
      structuralFiles: {},
      readme: null,
    };
    const graph = await load(data, [{ from: `${app}src`, to: 'src' }]);

    expect(graph.nodes.find(node => node.id === 'main')?.connections)
      .toContainEqual(expect.objectContaining({ to: 'build', type: 'references' }));
  });

  it('acquires authored Markdown from contentPath after it is relocated', async () => {
    const physicalDoc = `${app}content/guide.md`;
    const source = new FileSystemSource('.', {
      repo: 'template',
      tree: [blob(physicalDoc)],
      readFile: async path => path === physicalDoc
        ? '---\nid: guide\ntitle: Guide\n---\nMoved content.'
        : null,
    });

    const graph = await loadKnowledgeBase(DEFAULT_CONFIG, {
      source,
      pathMappings: [{ from: `${app}content`, to: 'content' }],
    });

    expect(graph.nodes.find(node => node.id === 'guide')?.source)
      .toEqual({ type: 'authored', file: physicalDoc });
  });

  it('retains authored Markdown under a physically configured contentPath', async () => {
    const physicalDoc = `${app}content/guide.md`;
    const sibling = `${app}contents/other.md`;
    const source = new FileSystemSource('.', {
      repo: 'template',
      contentPath: `${app}content`,
      tree: [blob(physicalDoc), blob(sibling)],
      readFile: async path => path === physicalDoc || path === sibling ? '# Content' : null,
    });
    const pathMappings = [{ from: `${app}content`, to: 'content' }];

    const data = await source.getRepoData({ pathMappings });
    expect(Object.keys(data.authoredContent)).toEqual([physicalDoc]);
    const graph = await loadKnowledgeBase(DEFAULT_CONFIG, { source, pathMappings });
    expect(graph.nodes.find(node => node.id === 'guide')?.source)
      .toEqual({ type: 'authored', file: physicalDoc });
  });

  it.each(['', '.'])('root-scan mode %s matches physical or logical root Markdown', async contentPath => {
    const files = ['guide.md', 'archive/loose.md', 'archive/nested.md', 'README.md'];
    const source = new FileSystemSource('.', {
      repo: 'template',
      contentPath,
      tree: files.map(blob),
      readFile: async path => files.includes(path) ? '# Content' : null,
    });
    const pathMappings = [
      { from: 'guide.md', to: 'moved/guide.md' },
      { from: 'archive/loose.md', to: 'loose.md' },
    ];

    const data = await source.getRepoData({ pathMappings });
    expect(Object.keys(data.authoredContent)).toEqual(['guide.md', 'archive/loose.md']);
    expect(data.readme).toBe('# Content');
    const graph = await loadKnowledgeBase(DEFAULT_CONFIG, { source, pathMappings });
    expect(graph.nodes.find(node => node.id === 'guide')?.source)
      .toEqual({ type: 'authored', file: 'guide.md' });
    expect(graph.nodes.find(node => node.id === 'loose')?.source)
      .toEqual({ type: 'authored', file: 'archive/loose.md' });
  });

  it('resolves relative Markdown links from the physical authored location', async () => {
    const physicalDoc = `${app}src/notes.md`;
    const physicalTarget = `${app}scripts/build.ts`;
    const data = {
      ...fixture(app),
      tree: [blob(physicalDoc), blob(physicalTarget)],
      authoredContent: {
        [physicalDoc]: `---\nid: notes\n---\n[Build](../scripts/build.ts)`,
      },
      nodemapRaw: null,
      nodemapFiles: {},
      nodemapDirs: {},
      structuralFiles: {},
      readme: null,
    };
    const graph = await load(data, [
      { from: physicalDoc, to: 'docs/nested/notes.md' },
      { from: `${app}scripts`, to: 'scripts' },
    ]);

    expect(graph.edges).toContainEqual(expect.objectContaining({
      from: 'notes',
      to: 'file-scripts/build.ts',
      type: 'references',
    }));
  });

  it('prefers an existing logical relative target over a physical spelling', async () => {
    const physicalDoc = `${app}src/notes.md`;
    const data = {
      ...fixture(app),
      tree: [
        ...fixture(app).tree,
        blob('scripts/tool.ts'),
        blob(`${app}scripts/tool.ts`),
      ],
      authoredContent: {
        [physicalDoc]: '---\nid: notes\n---\n[Tool](../scripts/tool.ts)',
      },
      nodemapRaw: null,
      nodemapFiles: {},
      nodemapDirs: {},
      structuralFiles: {},
      readme: null,
    };
    const graph = await load(data, [{ from: `${app}src`, to: 'src' }]);

    expect(graph.edges).toContainEqual(expect.objectContaining({
      from: 'notes',
      to: 'file-scripts/tool.ts',
      type: 'references',
    }));
    expect(graph.edges).not.toContainEqual(expect.objectContaining({
      from: 'notes',
      to: `file-${app}scripts/tool.ts`,
    }));
  });

  it('keeps rich-Markdown generated identity logical and its source physical', async () => {
    const physicalDoc = `${app}docs/original.md`;
    const data = {
      ...fixture(app),
      tree: [blob(physicalDoc)],
      authoredContent: {
        [physicalDoc]: `---\ntitle: Guide\ndisplay: rich-markdown\n---\n# Guide\n\nRich content.`,
      },
      nodemapRaw: null,
      nodemapFiles: {},
      nodemapDirs: {},
      structuralFiles: {},
      readme: null,
    };
    const graph = await load(data, [
      { from: physicalDoc, to: 'content/guide.md' },
    ]);
    const guide = graph.nodes.find(node => node.provider === 'authored-rich-markdown');

    expect(guide?.id).toBe('guide');
    expect(guide?.identity).toBe('urn:content:guide');
    expect(guide?.source).toEqual({ type: 'authored', file: physicalDoc });
    expect(guide?.sourceFile?.path).toBe(physicalDoc);
  });

  it('keeps legacy ids, containment, references and order for a relocated project', async () => {
    const before = await load(fixture());
    const after = await load(fixture(app, ''), mappings);

    expect(logicalView(after)).toEqual(logicalView(before));
    expect(logicalView(before).edges.filter(e => e.startsWith('entry '))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^entry \S+ app /)]),
    );
    expect(logicalView(before).edges.join('\n')).toContain('architecture references file-src/views/reading/View.tsx');
    expect(logicalView(before).nodes.map(n => n.id)).toContain('gh-action-src-tools-action-yml');
  });

  it('resolves physical file mentions and Markdown links against mapped files', async () => {
    const physicalFile = 'packages/app/lib/foo.ts';
    const data = {
      ...fixture(),
      tree: [blob(physicalFile)],
      authoredContent: {
        'content/notes.md': `See ${physicalFile}.\n\n[Build](${physicalFile})`,
      },
      nodemapRaw: null,
      nodemapFiles: {},
      nodemapDirs: {},
      structuralFiles: {},
      readme: null,
    };
    const graph = await load(data, [{ from: 'packages/app/lib', to: 'src' }]);

    expect(graph.nodes.find(node => node.id === 'notes')?.rawContent).toContain(physicalFile);
    expect(graph.nodes.find(node => node.id === 'notes')?.connections)
      .toContainEqual(expect.objectContaining({ to: 'file-src/foo.ts', type: 'references' }));
    expect(graph.edges).toContainEqual(expect.objectContaining({
      from: 'notes',
      to: 'file-src/foo.ts',
      type: 'references',
    }));
  });

  it('preserves explicit node IDs in inline links before translating verified files', async () => {
    const data = {
      ...fixture(app),
      authoredContent: {
        'content/notes.md': `---
id: notes
---
[Overview](packages/app/src/overview)
[Explicit file-shaped ID](packages/app/src/App.tsx)
[Unknown](packages/app/src/missing)`,
        'content/overview.md': '---\nid: packages/app/src/overview\n---\nOverview.',
        'content/custom.md': '---\nid: packages/app/src/App.tsx\n---\nCustom.',
        'content/other.md': '---\nid: other\n---\n[File](packages/app/src/helper.js)',
      },
      nodemapRaw: null,
      readme: null,
    };
    const graph = await load(data, [{ from: 'packages/app/src', to: 'src' }]);
    const inlineTargets = (id: string) => graph.nodes.find(node => node.id === id)?.connections
      .filter(connection => connection.source === 'inline').map(connection => connection.to);

    expect(inlineTargets('notes')).toEqual([
      'packages/app/src/overview',
      'packages/app/src/App.tsx',
      'packages/app/src/missing',
    ]);
    expect(inlineTargets('other')).toEqual(['src/helper.js']);
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: 'notes', to: 'packages/app/src/overview', source: 'inline' }),
      expect.objectContaining({ from: 'notes', to: 'packages/app/src/App.tsx', source: 'inline' }),
    ]));
  });

  it('resolves physical-relative references while preserving logical-relative precedence', async () => {
    const raw = [
      '[build](../../../scripts/build.ts) and `../../../scripts/build.ts`.',
      '[main](../src/main.tsx) and `../src/main.tsx`.',
      '[tool](../scripts/tool.ts) and `../scripts/tool.ts`.',
      '[ambiguous](../public/shared.ts) and `../public/shared.ts`.',
      '[escape](../../../../../scripts/missing.ts).',
    ].join('\n');
    const data = {
      ...fixture(app),
      tree: [
        ...fixture(app).tree,
        blob('packages/app/scripts/tool.ts'),
        blob('packages/app/public/shared.ts'),
        blob('public/shared.ts'),
      ],
      authoredContent: { 'packages/app/src/notes.md': raw },
    };
    const graph = await load(data, [{ from: 'packages/app/src', to: 'src' }]);
    const node = graph.nodes.find(candidate => candidate.id === 'notes');

    expect(node?.rawContent).toBe(raw);
    for (const target of ['scripts/build.ts', 'src/main.tsx', 'packages/app/scripts/tool.ts', 'public/shared.ts']) {
      expect(node?.connections).toEqual(expect.arrayContaining([
        expect.objectContaining({ to: target, source: 'inline' }),
        expect.objectContaining({ to: `file-${target}`, source: 'inferred' }),
      ]));
      expect(graph.edges).toContainEqual(expect.objectContaining({
        from: 'notes', to: `file-${target}`, type: 'references',
      }));
    }
    expect(node?.connections.some(connection => connection.to.includes('packages/app/public/shared.ts'))).toBe(false);
    expect(node?.connections.some(connection => connection.to.includes('missing.ts'))).toBe(false);
  });

  it('accepts authored references written with either spelling', async () => {
    const legacy = await load(fixture(app, ''), mappings);
    const updated = await load(fixture(app, app), mappings);
    const edges = (graph: Graph) => logicalView(graph).edges;

    expect(edges(updated)).toEqual(edges(legacy));
  });

  it('keeps containment for a frontmatter parent that names a physical directory', async () => {
    const data = fixture(app);
    data.authoredContent['content/child.md'] = `---
id: child
parent: dir-${app}src
---
Child.`;
    const graph = await load(data, mappings);

    expect(graph.nodes.find(n => n.id === 'child')?.parent).toBe('dir-src');
    expect(graph.edges).toContainEqual(expect.objectContaining({ from: 'dir-src', to: 'child' }));
  });

  it('infers directory references from physical paths without rewriting authored text', async () => {
    const data = fixture(app);
    const relocatedMappings = mappings.map(mapping =>
      mapping.from === `${app}src` ? { ...mapping, to: 'logical-src' } : mapping);
    data.issues = [{
      number: 7,
      title: 'Relocated source',
      body: `## Paths\n\nSee \`${app}src/engine\`.\n\n## Details\n\nMore information.`,
      state: 'open',
      labels: [],
      html_url: '',
      created_at: '',
      updated_at: '',
    }];
    const graph = await load(data, relocatedMappings);
    const readme = graph.nodes.find(node => node.id === 'readme');
    const issueSection = graph.nodes.find(node => node.id === 'issue-7/paths');

    expect(readme?.rawContent).toContain(`\`${app}src/engine\``);
    expect(readme?.connections).toContainEqual(expect.objectContaining({ to: 'dir-logical-src/engine' }));
    expect(graph.edges).toContainEqual(expect.objectContaining({
      from: 'readme',
      to: 'dir-logical-src/engine',
      type: 'references',
    }));
    expect(issueSection?.connections).toContainEqual(expect.objectContaining({
      to: 'dir-logical-src/engine',
      type: 'references',
    }));
  });

  it('does not broaden logical directory mentions when path mapping is disabled', async () => {
    const data = fixture();
    data.readme = 'The implementation lives in src/engine and is described here.';

    const graph = await load(data);

    expect(graph.edges).not.toContainEqual(expect.objectContaining({
      from: 'readme',
      to: 'dir-src/engine',
      type: 'references',
    }));
  });

  it('preserves distinct edge types when both targets are mapped to one file', async () => {
    const graph = await load(fixture(app), mappings);
    const multi = graph.nodes.find(node => node.id === 'multi');

    expect(multi?.connections.filter(connection => connection.to === 'file-src/App.tsx').map(connection => connection.type))
      .toEqual(['imports', 'references']);
    expect(graph.edges.filter(edge => edge.from === 'multi' && edge.to === 'file-src/App.tsx').map(edge => edge.type))
      .toEqual(['imports', 'references']);
  });

  it('preserves custom file-shaped IDs without a matching file-tree identity', async () => {
    const customId = 'file-packages/app/src/virtual.ts';
    const customParent = 'dir-packages/app/src/custom';
    const data = fixture(app);
    data.authoredContent['content/holder.md'] = `---
id: holder
connections:
  - to: ${customId}
---
Holder.`;
    data.authoredContent['content/custom.md'] = `---
id: ${customId}
identity: urn:file:packages/app/src/virtual.ts
---
Custom target.`;
    data.authoredContent['content/child.md'] = `---
id: child
parent: ${customParent}
---
Child.`;
    data.authoredContent['content/custom-parent.md'] = `---
id: ${customParent}
---
Custom parent.`;

    const graph = await load(data, mappings);
    expect(graph.nodes.find(node => node.id === 'holder')?.connections)
      .toContainEqual(expect.objectContaining({ to: customId, source: 'frontmatter' }));
    expect(graph.nodes.find(node => node.id === customId)?.identity)
      .toBe('urn:file:packages/app/src/virtual.ts');
    expect(graph.edges).toContainEqual(expect.objectContaining({
      from: 'holder',
      to: customId,
      source: 'frontmatter',
    }));
    expect(graph.nodes.find(node => node.id === 'child')?.parent).toBe(customParent);
    expect(graph.edges).toContainEqual(expect.objectContaining({
      from: customParent,
      to: 'child',
      type: 'contains',
    }));
  });

  it('rewrites references only when the mapped file-tree node exists', async () => {
    const data = fixture(app);
    data.authoredContent['content/holder.md'] = `---
id: holder
connections:
  - to: file-${app}src/App.tsx
---
Holder.`;

    const graph = await load(data, mappings);
    expect(graph.nodes.find(node => node.id === 'holder')?.connections)
      .toContainEqual(expect.objectContaining({ to: 'file-src/App.tsx', source: 'frontmatter' }));
    expect(graph.edges).toContainEqual(expect.objectContaining({
      from: 'holder',
      to: 'file-src/App.tsx',
      source: 'frontmatter',
    }));
  });

  it('reports physical locations for reading and editing', async () => {
    const data = fixture(app);
    data.contentModel = { ...loadFixtureSource(), root: `${app}src/model` };
    const graph = await load(data, mappings);
    const source = (id: string) => graph.nodes.find(n => n.id === id)?.source;

    expect(source('file-src/App.tsx')).toEqual({ type: 'file', path: `${app}src/App.tsx` });
    expect(source('dir-src')).toEqual({ type: 'file', path: `${app}src` });
    expect(source('dir-content')).toEqual({ type: 'file', path: 'content' });
    expect(source('app')).toEqual({ type: 'file', path: `${app}src/App.tsx` });
    expect(source('notes')).toEqual({ type: 'authored', file: `${app}src/notes.md` });
    expect(graph.nodes.find(node => node.id === 'notes')?.identity).toBe('urn:file:src/notes.md');
    expect(source('script')).toEqual({ type: 'file', path: `${app}src/helper.js` });
    expect(graph.nodes.find(node => node.id === 'script')?.identity).toBe('urn:file:src/helper.js');
    expect(graph.nodes.filter(node => node.provider === 'files').map(node => node.id))
      .not.toContain('file-src/helper.js');
    expect(source('gh-action-src-tools-action-yml')).toMatchObject({ ref: `${app}src/tools/action.yml` });
    const modelFiles = graph.nodes.flatMap(n => (n.sourceFile ? [n.sourceFile.path] : []));
    expect(modelFiles.length).toBeGreaterThan(0);
    expect(modelFiles.every(path => path.startsWith(`${app}src/model/`))).toBe(true);
  });

  it('leaves the graph unchanged when no mapping is given', async () => {
    expect(await load(fixture(app), [])).toEqual(await load(fixture(app)));
  });

  it('preserves supplied tree order when mapping paths', () => {
    const dir = (path: string): GHTreeItem => ({ ...blob(path), type: 'tree' });
    const physical = [blob('z.ts'), dir('pkg'), blob('a-b.ts'), dir('pkg/src'), blob('pkg/src/x.ts')];
    const plan = planPathMapping([{ from: 'pkg/src', to: 'a' }], physical);

    expect(plan?.tree.map(item => item.path)).toEqual(['z.ts', 'pkg', 'a-b.ts', 'a', 'a/x.ts']);
  });

  it('resolves directories synthesized by file-only mappings to physical directories', () => {
    const plan = planPathMapping(
      [{ from: 'packages/app/src/a.ts', to: 'src/a.ts' }],
      [blob('packages/app/src/a.ts')],
    );

    expect(plan?.toPhysical('src')).toBe('packages/app/src');
  });

  it('maps synthetic logical parents of root-level physical sources to the repository root', () => {
    const plan = planPathMapping(
      [{ from: 'src', to: 'packages/app/src' }],
      [blob('src/index.ts')],
    );

    expect(plan?.toPhysical('packages/app')).toBe('');
    expect(plan?.toPhysical('packages')).toBe('');
    expect(plan?.toPhysical('packages/app/src')).toBe('src');
  });

  it('uses the physical repository root for each synthesized logical ancestor', async () => {
    const data = {
      ...fixture(),
      tree: [blob('src/index.ts')],
      authoredContent: {},
      nodemapRaw: null,
      readme: null,
    };
    const graph = await loadKnowledgeBase(DEFAULT_CONFIG, {
      source: sourceOf(data),
      pathMappings: [{ from: 'src', to: 'packages/app/src' }],
      fileTree: { maxDirectoryDepth: 3 },
    });

    for (const id of ['dir-packages', 'dir-packages/app']) {
      expect(graph.nodes.find(node => node.id === id)?.source).toEqual({ type: 'file', path: '' });
    }
  });

  it('maps matching authored identities even when no file tree is available', () => {
    const plan = planPathMapping([{ from: `${app}src`, to: 'src' }], []);
    const mapped = plan?.transform.apply([
      {
        id: 'notes',
        title: 'Notes',
        cluster: 'docs',
        content: '',
        rawContent: '',
        emoji: 'Document',
        connections: [],
        source: { type: 'authored', file: `${app}src/notes.md` },
        identity: `urn:file:${app}src/notes.md`,
      },
      {
        id: 'custom',
        title: 'Custom',
        cluster: 'docs',
        content: '',
        rawContent: '',
        emoji: 'Document',
        connections: [],
        source: { type: 'authored', file: 'content/custom.md' },
        identity: `urn:file:${app}src/virtual.ts`,
      },
      {
        id: 'directory',
        title: 'src/',
        cluster: 'infra',
        content: '',
        rawContent: '',
        emoji: 'Folder',
        connections: [],
        source: { type: 'file', path: `${app}src/` },
        identity: `urn:file:${app}src/`,
      },
    ], { readme: null });

    expect(mapped?.[0]?.identity).toBe('urn:file:src/notes.md');
    expect(mapped?.[0]?.source).toEqual({ type: 'authored', file: `${app}src/notes.md` });
    expect(mapped?.[1]?.identity).toBe(`urn:file:${app}src/virtual.ts`);
    expect(mapped?.[2]?.identity).toBe('urn:file:src/');
  });

  it('maps nodemap file and directory identities when the filesystem tree is disabled', async () => {
    const physicalFile = `${app}src/helper.js`;
    const physicalDir = `${app}src/`;
    const nodemap = `nodes:
  - id: helper
    file: ${physicalFile}
  - id: source-dir
    directory: ${physicalDir}`;
    const source = new FileSystemSource('.', {
      repo: 'template',
      includeFileTree: false,
      tree: [blob(physicalFile), blob('nodemap.yaml')],
      readFile: async path => path === 'nodemap.yaml' ? nodemap : path === physicalFile ? 'export const helper = true;' : null,
      listDir: async dir => dir === physicalDir ? [blob(physicalFile)] : [],
    });
    const graph = await loadKnowledgeBase(DEFAULT_CONFIG, {
      source,
      pathMappings: [{ from: `${app}src`, to: 'src' }],
    });

    expect(graph.nodes.find(node => node.id === 'helper')?.identity).toBe('urn:file:src/helper.js');
    expect(graph.nodes.find(node => node.id === 'source-dir')?.identity).toBe('urn:file:src/');
    expect(graph.nodes.some(node => node.provider === 'files')).toBe(false);
  });

  it('rejects logical directories assembled from multiple physical directories', () => {
    const plan = () => planPathMapping(
      [
        { from: 'packages/a/a.ts', to: 'src/a.ts' },
        { from: 'packages/b/b.ts', to: 'src/b.ts' },
      ],
      [blob('packages/a/a.ts'), blob('packages/b/b.ts')],
    );

    expect(plan).toThrow(/multiple physical source directories/);
  });

  it.each([
    ['mapped directory', 'a'],
    ['implicit parent directory', 'a/b'],
  ])('rejects a logical file colliding with a %s', (_label, target) => {
    const dir = (path: string): GHTreeItem => ({ ...blob(path), type: 'tree' });

    expect(() => planPathMapping(
      [{ from: 'packages/app', to: target }],
      [blob('a'), dir('packages/app')],
    )).toThrow(/pathMappings collision/);
  });

  it('translates paths for consumers, honouring segment boundaries', () => {
    expect(toLogicalPath(`${app}src/App.tsx`, mappings)).toBe('src/App.tsx');
    expect(toLogicalPath(`${app}canvas.html`, mappings)).toBe('canvas.html');
    expect(toLogicalPath(`${app}src-old/App.tsx`, mappings)).toBe(`${app}src-old/App.tsx`);
    expect(toLogicalPath('a/b/x', [{ from: 'a', to: 'one' }, { from: 'a/b', to: 'two' }])).toBe('two/x');
    expect(toLogicalPath('pkg/.config/x', [{ from: 'pkg/.config', to: 'settings/.config' }]))
      .toBe('settings/.config/x');
  });

  it.each([
    ['two files at one logical path', ['src/App.tsx', `${app}src/App.tsx`]],
    ['a file where a directory belongs', ['src', `${app}src/App.tsx`]],
  ])('rejects %s', async (_label, paths) => {
    const data = { ...fixture(), tree: paths.map(blob) };
    await expect(load(data, mappings)).rejects.toThrow(/pathMappings collision/);
  });

  it.each<[string, PathMapping[]]>([
    ['empty', [{ from: '', to: 'src' }]],
    ['absolute', [{ from: '/a', to: 'src' }]],
    ['trailing slash', [{ from: 'a/', to: 'src' }]],
    ['backslash', [{ from: 'a\\b', to: 'src' }]],
    ['dot segment', [{ from: 'a/../b', to: 'src' }]],
    ['chained', [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }]],
    ['self-nesting', [{ from: 'a', to: 'a/b' }]],
    ['duplicate source', [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }]],
    ['duplicate target', [{ from: 'a', to: 'c' }, { from: 'b', to: 'c' }]],
  ])('rejects %s mappings, even for an empty tree', async (_label, invalid) => {
    await expect(load({ ...fixture(), tree: [] }, invalid)).rejects.toThrow(RangeError);
  });
});
