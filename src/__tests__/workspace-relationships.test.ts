import { describe, expect, it } from 'vitest';
import {
  buildGraph, DEFAULT_CONFIG, loadKnowledgeBase, parseMarkdownFile, treeToNodes,
} from '../index';
import type { GHTreeItem } from '../github-types';
import type { RepoData, RepoSource } from '../sources/repo-data';

const paths = ['src/App.tsx', 'src/components/Card.tsx', 'public/config.json', 'public/assets/theme.css'];

function fixture(prefix: string): RepoData {
  const tree: GHTreeItem[] = paths.map(path => ({
    path: `${prefix}${path}`, type: 'blob', mode: '', sha: '', url: '',
  }));
  return {
    repo: 'template', tree,
    authoredContent: {
      'content/architecture.md': `---
id: architecture
---
${paths.map(path => `Uses \`${prefix}${path}\`.`).join('\n')}
Uses \`${prefix}src/App.tsx\` again.`,
    },
    nodemapRaw: null, listFiles: async () => [], issues: [], pullRequests: [],
    commits: [], branches: [], repoMetadata: null, releases: [],
    structuralFiles: {}, structuredNodeMapRaw: null, contentModel: null, readme: null,
  };
}

describe('workspace-nested graph relationships', () => {
  it('reproduces the legacy grouping loss without changing the default', () => {
    const root = treeToNodes(fixture('').tree, 'template');
    const nested = treeToNodes(fixture('packages/template-atlas/').tree, 'template');
    expect(root.filter(n => n.id.startsWith('dir-')).map(n => n.id)).toEqual([
      'dir-src', 'dir-src/components', 'dir-public', 'dir-public/assets',
    ]);
    expect(nested.filter(n => n.id.startsWith('dir-')).map(n => n.id)).toEqual([
      'dir-packages/template-atlas',
    ]);
  });

  it.each(['', 'packages/template-atlas/', 'packages/@scope/template-atlas/'])('retains authored references and containment for %s', async prefix => {
    const data = fixture(prefix);
    const source = { getRepoData: async () => data } as RepoSource;
    const options = prefix ? { fileTree: { maxDirectoryDepth: prefix.split('/').length + 1 } } : {};
    const { graph } = await loadKnowledgeBase(source, DEFAULT_CONFIG, undefined, options);
    const scriptingGraph = await loadKnowledgeBase(DEFAULT_CONFIG, { source, ...options });
    expect(scriptingGraph).toEqual(graph);

    for (const path of paths) {
      const fullPath = `${prefix}${path}`;
      const parent = fullPath.slice(0, fullPath.lastIndexOf('/'));
      expect(graph.nodes.find(n => n.id === `file-${fullPath}`)).toMatchObject({
        parent: `dir-${parent}`, identity: `urn:file:${fullPath}`,
        source: { type: 'file', path: fullPath },
      });
      expect(graph.edges).toContainEqual(expect.objectContaining({
        from: 'architecture', to: `file-${fullPath}`, type: 'references',
      }));
      expect(graph.edges).toContainEqual(expect.objectContaining({
        from: `dir-${parent}`, to: `file-${fullPath}`, type: 'contains',
      }));
    }
    expect(graph.edges.filter(e => e.from === 'architecture' && e.type === 'references')).toHaveLength(4);
    if (prefix) {
      expect(graph.edges).toContainEqual(expect.objectContaining({
        from: `dir-${prefix}src`, to: `dir-${prefix}src/components`,
        type: 'contains',
      }));
      expect(graph.nodes.some(n => n.id === 'file-src/App.tsx')).toBe(false);
      expect(graph.nodes.some(n => n.id === 'dir-src')).toBe(false);
    }
    for (const node of graph.nodes.filter(n => n.provider === 'files' && n.parent)) {
      expect(graph.nodes.some(parent => parent.id === node.parent)).toBe(true);
    }
  });

  it('extracts full workspace paths without suffix matches or duplicate references', () => {
    const node = parseMarkdownFile('content/page.md', [
      '`packages/template-atlas/src/App.tsx`',
      '`packages/template-atlas/src/App.tsx`',
      '`src/App.tsx`', '`scripts/build.js`', '`content/page.md`', '`public/config.json`',
      '`./src/App.tsx`', 'https://example.test/src/Remote.tsx',
    ].join('\n'));
    expect(node.connections.filter(c => c.type === 'references').map(c => c.to)).toEqual([
      'file-packages/template-atlas/src/App.tsx', 'file-src/App.tsx',
      'file-scripts/build.js', 'file-content/page.md', 'file-public/config.json',
    ]);
  });

  it.each([
    'packages/template+atlas/src/App.tsx',
    'packages/templáte/src/App.tsx',
    'packages/templa\u0301te/src/App.tsx',
    'src/C++.tsx',
  ])('retains special path characters in %s without linking a suffix', target => {
    const node = parseMarkdownFile('content/page.md', `Uses \`${target}\`.`);
    const suffix = target.slice(target.indexOf('src/'));
    const tree = [target, suffix].map(path => ({
      path, type: 'blob' as const, mode: '', sha: '', url: '',
    }));
    const graph = buildGraph([node, ...treeToNodes(tree, 'template')], []);
    expect(node.connections.filter(c => c.type === 'references').map(c => c.to))
      .toEqual([`file-${target}`]);
    expect(graph.edges.filter(e => e.from === node.id && e.type === 'references').map(e => e.to))
      .toEqual([`file-${target}`]);
  });

  it.each([
    ['/src/App.tsx', 'src/App.tsx'],
    ['entry:src/App.tsx', 'src/App.tsx'],
    ['entry:/src/App.tsx', 'src/App.tsx'],
    ['/packages/template-atlas/src/App.tsx', 'packages/template-atlas/src/App.tsx'],
    ['entry:packages/template-atlas/src/App.tsx', 'packages/template-atlas/src/App.tsx'],
    ['entry:/packages/template-atlas/src/App.tsx', 'packages/template-atlas/src/App.tsx'],
  ])(
    'extracts %s as %s', (reference, target) => {
      const node = parseMarkdownFile('content/page.md', reference);
      expect(node.connections.filter(c => c.type === 'references').map(c => c.to))
        .toEqual([`file-${target}`]);
      const tree = [{ path: target, type: 'blob' as const, mode: '', sha: '', url: '' }];
      const graph = buildGraph([node, ...treeToNodes(tree, 'template')], []);
      expect(graph.edges).toContainEqual(expect.objectContaining({
        from: node.id, to: `file-${target}`, type: 'references',
      }));
    },
  );

  it('does not infer file paths from URLs even when corresponding nodes exist', () => {
    const node = parseMarkdownFile('content/page.md', [
      'https://example.test/src/Remote.tsx',
      'https://example.test:8080/src/Remote.tsx?next=src/App.tsx',
      'ftp://example.test/src/Remote.tsx',
      'HTTPS:src/Remote.tsx',
      '[Remote](https://example.test/src/Remote.tsx)',
      '[Remote](ftp://example.test/src/Remote.tsx)',
      '[Remote](HTTPS:src/Remote.tsx)',
    ].join('\n'));
    expect(node.connections.filter(c => c.type === 'references')).toEqual([]);
  });

  it('does not link URL suffixes after parentheses while retaining nearby local references', () => {
    const node = parseMarkdownFile('content/page.md', [
      '[Remote](https://github.com/owner/repo/blob/feature(ui)/src/App.tsx)',
      'https://example.test/a(b(c))/src/App.tsx',
      '[FTP](ftp://example.test/a(b)/src/App.tsx)',
      'See (src/Local.tsx) and [local](src/Local.tsx).',
    ].join('\n'));
    const tree = ['src/App.tsx', 'src/Local.tsx'].map(path => ({
      path, type: 'blob' as const, mode: '', sha: '', url: '',
    }));
    const graph = buildGraph([node, ...treeToNodes(tree, 'template')], []);
    expect(node.connections.filter(c => c.to === 'file-src/App.tsx')).toEqual([]);
    expect(graph.edges.filter(e => e.from === node.id && e.type === 'references').map(e => e.to))
      .toEqual(['file-src/Local.tsx']);
  });

  it('treats URL punctuation as part of the URL without swallowing adjacent Markdown links', () => {
    const node = parseMarkdownFile('content/page.md', [
      "[Remote](https://example.test/guide/O'Reilly/src/App.tsx)[Local](src/Adjacent.tsx)",
      "https://example.test/a!$&'()*+,;=:@%5B%5D/src/App.tsx?next=src/App.tsx#section",
      '[Remote](https://example.test/a(b)[c]/src/App.tsx) (src/Nearby.tsx)',
      '[Remote](https://example.test/a\\(b\\)/src/App.tsx)',
      "'https://example.test/O'Reilly/src/App.tsx' `src/Quoted.tsx`",
    ].join('\n'));
    const paths = ['src/App.tsx', 'Reilly/src/App.tsx', 'src/Adjacent.tsx', 'src/Nearby.tsx', 'src/Quoted.tsx'];
    const tree = paths.map(path => ({ path, type: 'blob' as const, mode: '', sha: '', url: '' }));
    const graph = buildGraph([node, ...treeToNodes(tree, 'template')], []);
    expect(graph.edges.filter(e => e.from === node.id && e.type === 'references').map(e => e.to).sort())
      .toEqual(['file-src/Adjacent.tsx', 'file-src/Nearby.tsx', 'file-src/Quoted.tsx']);
  });

  it.each([
    ['adjacent links', '[Remote](https://example.test)[Local](src/App.tsx)', 'src/App.tsx'],
    ['adjacent workspace links', '[Remote](https://example.test)[Local](packages/template-atlas/src/App.tsx)', 'packages/template-atlas/src/App.tsx'],
    ['linked image', '[![Open](https://example.test/badge.svg)](src/App.tsx)', 'src/App.tsx'],
    ['linked workspace image', '[![Open](https://example.test/badge.svg)](packages/template-atlas/src/App.tsx)', 'packages/template-atlas/src/App.tsx'],
  ])('retains the file edge for %s', (_description, content, target) => {
    const node = parseMarkdownFile('content/page.md', content);
    const paths = [...new Set([target, 'src/App.tsx'])];
    const tree = paths.map(path => ({ path, type: 'blob' as const, mode: '', sha: '', url: '' }));
    const graph = buildGraph([node, ...treeToNodes(tree, 'template')], []);
    expect(graph.edges.filter(e => e.from === node.id && e.type === 'references').map(e => e.to))
      .toEqual([`file-${target}`]);
  });

  it.each([
    ['content/page.md', '../src/App.tsx', 'src/App.tsx'],
    ['packages/template-atlas/content/page.md', '../src/App.tsx', 'packages/template-atlas/src/App.tsx'],
    ['packages/@scope/template-atlas/content/guides/page.md', '../../src/App.tsx', 'packages/@scope/template-atlas/src/App.tsx'],
    ['content/page.md', '../packages/template-atlas/src/App.tsx', 'packages/template-atlas/src/App.tsx'],
    ['packages/template-atlas/src/docs/page.md', '../App.tsx', 'packages/template-atlas/src/App.tsx'],
    ['content/page.md', '../other/../src/App.tsx', 'src/App.tsx'],
  ])('resolves parent-relative Markdown links from %s', (source, target, resolved) => {
    const node = parseMarkdownFile(source, `[App](${target})\nAlso \`${target}\`.`);
    expect(node.connections).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: resolved, type: 'references', source: 'inline' }),
      expect.objectContaining({ to: `file-${resolved}`, type: 'references', source: 'inferred' }),
    ]));
    expect(node.connections.filter(c => c.to === `file-${resolved}`)).toHaveLength(1);
    const tree = [{ path: resolved, type: 'blob' as const, mode: '', sha: '', url: '' }];
    const graph = buildGraph([node, ...treeToNodes(tree, 'template')], []);
    expect(graph.edges).toContainEqual(expect.objectContaining({
      from: node.id, to: `file-${resolved}`, type: 'references',
    }));
  });

  it('does not resolve parent-relative paths above the repository root', () => {
    const node = parseMarkdownFile('content/page.md', '[App](../../src/App.tsx)');
    expect(node.connections.filter(c => c.type === 'references')).toEqual([]);
  });

  it('handles long path-like input and punctuation without suffix references', () => {
    const node = parseMarkdownFile('content/page.md', [
      'src/'.repeat(20_000),
      `src/${'.'.repeat(20_000)}`,
      `https://example.test/${'x'.repeat(20_000)}'/src/Remote.tsx`,
      'Uses packages/template-atlas/src/App.tsx.',
      'Uses packages/template-atlas/src/components without a file extension.',
    ].join('\n'));
    expect(node.connections.filter(c => c.type === 'references').map(c => c.to))
      .toEqual(['file-packages/template-atlas/src/App.tsx']);
  });

  it('caps deeper files at the requested depth and honors exclusions', () => {
    const tree = fixture('packages/template-atlas/').tree;
    const nodes = treeToNodes(tree, 'template', undefined, { maxDirectoryDepth: 3 });
    expect(nodes.find(n => n.id === 'file-packages/template-atlas/src/components/Card.tsx')?.parent)
      .toBe('dir-packages/template-atlas/src');
    expect(nodes.some(n => n.id === 'dir-packages/template-atlas/src/components')).toBe(false);
    expect(treeToNodes(tree, 'template', ['packages'], { maxDirectoryDepth: 4 }).map(n => n.id))
      .toEqual(['repo-root']);
    const shallow = treeToNodes(tree, 'template', undefined, { maxDirectoryDepth: 1 });
    expect(shallow.find(n => n.id === 'file-packages/template-atlas/src/App.tsx')?.parent)
      .toBe('dir-packages');
  });

  it.each([0, -1, 1.5, NaN, Infinity])('rejects invalid directory depth %s', maxDirectoryDepth => {
    expect(() => treeToNodes([], 'template', undefined, { maxDirectoryDepth }))
      .toThrow('maxDirectoryDepth must be a positive safe integer');
  });

  it('groups a relocated project as it grouped at the repository root', async () => {
    const root = 'packages/template-atlas';
    const original = [...paths, 'src/deep/er/File.ts', 'README.md'];
    const moved = original.map(path => (path === 'README.md' ? path : `${root}/${path}`));
    const unrelated = ['tools/a/b/c.ts', 'packages/other/src/index.ts'];
    const toTree = (list: string[]): GHTreeItem[] =>
      list.map(path => ({ path, type: 'blob', mode: '', sha: '', url: '' }));
    const unmap = (value: string) => value.replace(`${root}/`, '');
    const shape = (list: ReturnType<typeof treeToNodes>) =>
      list.map(n => [unmap(n.id), n.parent ? unmap(n.parent) : undefined, n.nodeType]);

    const before = treeToNodes(toTree([...original, ...unrelated]), 'template');
    const after = treeToNodes(toTree([...moved, ...unrelated]), 'template', undefined, { groupingRoots: [root] });
    const data = { ...fixture(''), tree: toTree([...moved, ...unrelated]) };
    const { graph } = await loadKnowledgeBase(
      { getRepoData: async () => data } as RepoSource, DEFAULT_CONFIG, undefined,
      { fileTree: { groupingRoots: [root] } },
    );

    for (const node of before.filter(n => /^(dir|file)-(src|public)/.test(n.id))) {
      const relocated = shape(after).find(([id]) => id === node.id);
      expect(relocated).toEqual([
        node.id, node.parent === 'repo-root' ? `dir-${root}` : node.parent, node.nodeType,
      ]);
      expect(graph.nodes.some(n => unmap(n.id) === node.id)).toBe(true);
    }
    // Ancestors of the root are real nodes, so the relocated subtree stays connected.
    expect(after.find(n => n.id === `dir-${root}`)?.parent).toBe('dir-packages');
    expect(after.find(n => n.id === 'dir-packages')?.parent).toBe('repo-root');
    // Paths outside the root keep their default grouping.
    for (const node of before.filter(n => /^(dir|file)-(tools|packages\/other)/.test(n.id))) {
      expect(after.find(n => n.id === node.id)?.parent).toBe(node.parent);
    }
    expect(after.some(n => n.id === 'dir-tools/a/b')).toBe(false);
    expect(after.some(n => n.id === 'dir-packages/other/src')).toBe(false);
  });

  it('counts depth from the longest matching grouping root on whole path segments', () => {
    const tree = ['apps/web/plugins/chart/src/index.ts', 'apps/web-legacy/src/lib/index.ts']
      .map(path => ({ path, type: 'blob' as const, mode: '', sha: '', url: '' }));
    const nodes = treeToNodes(tree, 'template', undefined, {
      groupingRoots: ['apps/web', 'apps/web/plugins/chart'],
    });
    expect(nodes.find(n => n.id === `file-${tree[0]!.path}`)?.parent).toBe('dir-apps/web/plugins/chart/src');
    expect(nodes.find(n => n.id === `file-${tree[1]!.path}`)?.parent).toBe('dir-apps/web-legacy');
  });

  it('connects every ancestor of a nested-only rooted group without changing outside grouping', () => {
    const tree = ['packages/app/src/components/Card.tsx', 'tools/deep/file.ts']
      .map(path => ({ path, type: 'blob' as const, mode: '', sha: '', url: '' }));
    const nodes = treeToNodes(tree, 'template', undefined, { groupingRoots: ['packages/app'] });
    const graph = buildGraph(nodes, []);
    const chain = [
      'repo-root', 'dir-packages', 'dir-packages/app', 'dir-packages/app/src',
      'dir-packages/app/src/components', 'file-packages/app/src/components/Card.tsx',
    ];
    for (let i = 1; i < chain.length; i++) {
      expect(nodes.find(node => node.id === chain[i])?.parent).toBe(chain[i - 1]);
      expect(graph.edges).toContainEqual(expect.objectContaining({
        from: chain[i - 1], to: chain[i], type: 'contains',
      }));
    }
    expect(nodes.some(node => node.id === 'dir-tools')).toBe(false);
    expect(nodes.find(node => node.id === 'dir-tools/deep')?.parent).toBe('dir-tools');
  });

  it.each(['packages/.app', 'packages/...', '.hidden'])(
    'accepts a dot-prefixed grouping root %s without changing hidden top-level filtering', root => {
      const path = `${root}/src/components/Card.tsx`;
      const tree = [{ path, type: 'blob' as const, mode: '', sha: '', url: '' }];
      const nodes = treeToNodes(tree, 'template', undefined, { groupingRoots: [root] });
      if (root.startsWith('.')) {
        expect(nodes.map(node => node.id)).toEqual(['repo-root']);
      } else {
        const graph = buildGraph(nodes, []);
        expect(nodes.find(node => node.id === `file-${path}`)?.parent).toBe(`dir-${root}/src/components`);
        expect(graph.edges).toContainEqual(expect.objectContaining({
          from: `dir-${root}/src`, to: `dir-${root}/src/components`, type: 'contains',
        }));
      }
    },
  );

  it.each(['', '/src', 'src/', 'a//b', './src', '../src', 'a/./b', 'a/../b', 'a\\b'])(
    'rejects invalid grouping root %j', root => {
      expect(() => treeToNodes([], 'template', undefined, { groupingRoots: [root] }))
        .toThrow('groupingRoots entries must be repository-relative directories');
    },
  );

  it('does not invent targets for stale authored references', () => {
    const data = fixture('packages/template-atlas/');
    const node = parseMarkdownFile('content/page.md', 'Uses `src/App.tsx`.');
    const graph = buildGraph([node, ...treeToNodes(data.tree, data.repo)], []);
    expect(graph.edges.some(e => e.from === node.id && e.type === 'references')).toBe(false);
  });
});
