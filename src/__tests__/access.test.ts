/**
 * Minimal access render-gate tests (#445, spec item 4).
 *
 * Core v0.3.0 carries label-only access descriptors (KBAccessLabel); the host
 * enforces. This template's minimal enforcement: labeled-sensitive nodes are
 * withheld from the assembled graph (buildGraph) and from the client-side
 * search index. Absent label = public (unchanged behavior).
 */
import { describe, it, expect, vi } from 'vitest';
import { isAccessWithheld, filterAccessWithheld, parseAccessLabel, readAccessLabel } from '../access';
import { buildGraph } from '../graph';
import { parseMarkdownFile } from '../parser';
import { orchestrate, orchestrateWithTransforms } from '../orchestrator';
import { ProviderRegistry, type GraphProvider, type ProviderResult } from '../providers';
import { stableStringify } from '../store/fingerprint';
import type { KBAccessLabel, KBNode } from '@anokye-labs/kbexplorer-core';
import type { KBConfig } from '@anokye-labs/kbexplorer-core';

function makeNode(id: string, overrides: Partial<KBNode> = {}): KBNode {
  return {
    id,
    title: `Node ${id}`,
    cluster: 'docs',
    content: `<p>${id} body</p>`,
    rawContent: `# ${id} heading\n\n${id} body searchword${id}`,
    connections: [],
    source: { type: 'authored', file: `${id}.md` },
    ...overrides,
  };
}

const CLUSTERS = [{ id: 'docs', name: 'Docs', color: '#888888' }];

describe('isAccessWithheld', () => {
  it('treats an absent label as public', () => {
    expect(isAccessWithheld(makeNode('a'))).toBe(false);
    expect(isAccessWithheld({})).toBe(false);
  });

  it.each([
    ['restricted'],
    ['confidential'],
    ['unknown'],
    ['RESTRICTED'], // case-insensitive
  ])('withholds classification %s', (classification) => {
    expect(isAccessWithheld({ access: { classification } })).toBe(true);
  });

  it.each([['private'], ['top-secret'], ['resticted'], ['bespoke-scheme']])(
    'withholds the unrecognized classification %s, as search does (#66)',
    (classification) => {
      expect(isAccessWithheld({ access: { classification } })).toBe(true);
    },
  );

  it.each([['public'], ['internal']])(
    'renders classification %s (label-only)',
    (classification) => {
      expect(isAccessWithheld({ access: { classification } })).toBe(false);
    },
  );

  it('withholds visibility: private, renders public/internal', () => {
    expect(isAccessWithheld({ access: { visibility: 'private' } })).toBe(true);
    expect(isAccessWithheld({ access: { visibility: 'public' } })).toBe(false);
    expect(isAccessWithheld({ access: { visibility: 'internal' } })).toBe(false);
    expect(isAccessWithheld({ access: { visibility: 'need-to-know' } })).toBe(true);
  });

  it('an empty label object is not withheld (no sensitive marking)', () => {
    expect(isAccessWithheld({ access: {} as KBAccessLabel })).toBe(false);
  });
});

describe('buildGraph — access render-gate', () => {
  it('excludes a restricted-labeled node and its edges from the graph', () => {
    const secret = makeNode('secret', {
      access: { classification: 'restricted' },
    });
    const open = makeNode('open', {
      connections: [{ to: 'secret', description: 'links to secret' }],
    });
    const graph = buildGraph([open, secret], CLUSTERS);

    expect(graph.nodes.map(n => n.id)).toEqual(['open']);
    expect(graph.edges.some(e => e.from === 'secret' || e.to === 'secret')).toBe(false);
    expect(graph.related['secret']).toBeUndefined();
  });

  it('leaves unlabeled (and label-only public) nodes untouched', () => {
    const a = makeNode('a', { connections: [{ to: 'b', description: 'a→b' }] });
    const b = makeNode('b', { access: { classification: 'internal' } });
    const graph = buildGraph([a, b], CLUSTERS);

    expect(graph.nodes.map(n => n.id).sort()).toEqual(['a', 'b']);
    expect(graph.edges.some(e => e.from === 'a' && e.to === 'b')).toBe(true);
    // The label still travels on the rendered node (label-only carriage).
    expect(graph.nodes.find(n => n.id === 'b')?.access?.classification).toBe('internal');
  });
});

describe('filterAccessWithheld', () => {
  it('is identity (same reference) when nothing is labeled sensitive', () => {
    const nodes = [makeNode('a'), makeNode('b')];
    expect(filterAccessWithheld(nodes)).toBe(nodes);
  });
});

describe('cluster extraction — access render-gate', () => {
  class RestrictedClusterProvider implements GraphProvider {
    id = 'restricted-cluster';
    name = 'Restricted cluster';
    dependencies: string[] = [];

    async resolve(): Promise<ProviderResult> {
      return {
        nodes: [
          makeNode('secret', {
            cluster: 'secret-project',
            access: { classification: 'restricted' },
          }),
          makeNode('open', { cluster: 'open-project' }),
        ],
        edges: [],
      };
    }
  }

  function registry(): ProviderRegistry {
    const result = new ProviderRegistry();
    result.register(new RestrictedClusterProvider());
    return result;
  }

  const config = { clusters: {} } as unknown as KBConfig;

  it('excludes withheld clusters from direct orchestration', async () => {
    const graph = await orchestrate(registry(), config);
    expect(graph.nodes.map(n => n.id)).toEqual(['open']);
    expect(graph.clusters.map(c => c.id)).not.toContain('secret-project');
  });

  it('excludes withheld clusters from transformed orchestration', async () => {
    const graph = await orchestrateWithTransforms(registry(), config, { readme: null });
    expect(graph.nodes.map(n => n.id)).toEqual(['open']);
    expect(graph.clusters.map(c => c.id)).not.toContain('secret-project');
  });

  it.each([
    ['direct', 'custom'],
    ['transformed', 'custom'],
    ['direct', 'kg'],
    ['transformed', 'kg'],
  ])('preserves withheld identity and configured addresses in %s orchestration with %s scheme', async (mode, scheme) => {
    const r = new ProviderRegistry();
    r.register({
      id: 'connections',
      name: 'Connections',
      async resolve() {
        return {
          nodes: [
            makeNode('open', { connections: [
              { to: 'kg://target', description: 'restricted target' },
              { to: `${scheme}://docs/other`, description: 'public target' },
            ] }),
            makeNode('secret', { identity: 'kg://target', cluster: 'secret-project', access: { classification: 'restricted' } }),
            makeNode('target'),
            makeNode('other'),
          ],
          edges: [],
        };
      },
    });
    const addressingConfig = { clusters: {}, identity: { scheme, authority: 'docs' } } as unknown as KBConfig;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const graph = mode === 'direct'
        ? await orchestrate(r, addressingConfig)
        : await orchestrateWithTransforms(r, addressingConfig, { readme: null }, []);
      expect(graph.nodes.find(n => n.id === 'open')?.connections.map(c => c.to)).toEqual(['kg://target', 'other']);
      expect(graph.edges).toEqual(expect.arrayContaining([expect.objectContaining({ from: 'open', to: 'other', source: 'frontmatter' })]));
      expect(graph.edges.some(e => e.from === 'open' && e.to === 'target' && e.source === 'frontmatter')).toBe(false);
      expect(graph.clusters.map(c => c.id)).not.toContain('secret-project');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('provider dependencies — access render-gate', () => {
  it('does not pass withheld nodes to dependent providers', async () => {
    let dependentInput: KBNode[] = [];
    const registry = new ProviderRegistry();
    registry.register({
      id: 'source',
      name: 'Source',
      async resolve(): Promise<ProviderResult> {
        return {
          nodes: [
            makeNode('secret', { access: { classification: 'restricted' } }),
            makeNode('open'),
          ],
          edges: [],
        };
      },
    });
    registry.register({
      id: 'dependent',
      name: 'Dependent',
      dependencies: ['source'],
      async resolve(_config, existingNodes): Promise<ProviderResult> {
        dependentInput = existingNodes;
        return { nodes: [], edges: [] };
      },
    });

    await orchestrate(registry, { clusters: {} } as unknown as KBConfig);

    expect(dependentInput.map(node => node.id)).toEqual(['open']);
  });
});

describe('authored frontmatter → access label (end to end)', () => {
  it('parses a frontmatter access label onto the node and the gate withholds it', () => {
    const raw = [
      '---',
      'id: secret-plan',
      'title: Secret Plan',
      'cluster: docs',
      'access:',
      '  classification: restricted',
      '  visibility: private',
      '---',
      '',
      'Top secret body.',
    ].join('\n');
    const node = parseMarkdownFile('content/secret-plan.md', raw);

    expect(node.access).toEqual({ classification: 'restricted', visibility: 'private' });
    const graph = buildGraph([node, makeNode('open')], CLUSTERS);
    expect(graph.nodes.map(n => n.id)).toEqual(['open']);
  });

  it('docs without an access frontmatter stay unlabeled', () => {
    const node = parseMarkdownFile(
      'content/plain.md',
      '---\nid: plain\ntitle: Plain\ncluster: docs\n---\n\nBody.',
    );
    expect(node.access).toBeUndefined();
  });
});

describe('readAccessLabel — fails closed', () => {
  it.each([[undefined], [null], [' '], [{}], [[]], [{ classification: '' }]])('reads %j as unlabeled', (value) => {
    expect(readAccessLabel(value)).toBeUndefined();
  });

  it.each([[['restricted']], [true], [{ classification: ['restricted'] }], [{ clasification: 'restricted' }]])(
    'reads the unreadable label %j as unknown',
    (value) => {
      expect(readAccessLabel(value)).toEqual({ classification: 'unknown' });
    },
  );

  // Core 0.6.0 drops the unreadable half and keeps the rest, which would show these.
  it.each([
    [{ classification: { restricted: null } }],
    [{ classification: ['restricted'], visibility: 'public' }],
    [{ classification: 'public', visibility: ['private'] }],
    [{ classification: 'constructor' }],
    [{ classification: 'public', visibility: 'constructor' }],
    [{ labels: 'restricted' }],
  ])('withholds the partly unreadable label %j', (value) => {
    expect(isAccessWithheld({ access: value as unknown as KBAccessLabel })).toBe(true);
  });

  it('still shows a label whose other fields are blank', () => {
    const access = { classification: 'public', visibility: '', labels: [] } as unknown as KBAccessLabel;
    expect(isAccessWithheld({ access })).toBe(false);
  });

  it('reads a cyclic object as unknown without recursing forever', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(readAccessLabel(cyclic)).toEqual({ classification: 'unknown' });
  });

  it.each([
    ['broken'],
    [{ kind: 'http' }],
    [{ kind: '', href: 'https://example.test' }],
    [{ kind: 'http', href: 3 }],
  ])('withholds a label with an unreadable policy reference %j', (sourcePolicyRef) => {
    expect(readAccessLabel({ classification: 'public', sourcePolicyRef })).toEqual({ classification: 'unknown' });
  });

  it('keeps policy pointers and still rejects unreadable classification', () => {
    const sourcePolicyRef = { kind: 'http', href: 'https://example.test/policy' };
    expect(readAccessLabel({ sourcePolicyRef })).toEqual({ sourcePolicyRef });
    expect(readAccessLabel({ classification: ['private'], sourcePolicyRef })).toEqual({
      classification: 'unknown',
      sourcePolicyRef,
    });
  });
});

describe('document access labels', () => {
  const doc = (access: string) => `---\nid: d\ntitle: D\ncluster: docs\naccess: ${access}\n---\nBody.\n`;

  it('withholds a valid cyclic YAML access label without serializing it', () => {
    const node = parseMarkdownFile(
      'content/cycle.md',
      '---\nid: cycle\ntitle: Cycle\ncluster: docs\naccess: &a {classification: top-secret, self: *a}\n---\nBody.\n',
    );
    expect(isAccessWithheld(node)).toBe(true);
  });

  it('does not retain cyclic policy references on parsed nodes', () => {
    const node = parseMarkdownFile('content/cycle.md', doc('&a {classification: public, sourcePolicyRef: *a}'));
    expect(isAccessWithheld(node)).toBe(true);
    expect(() => JSON.stringify(buildGraph([node], CLUSTERS))).not.toThrow();
    expect(() => stableStringify([node])).not.toThrow();
  });

  it('preserves usable policy pointers without retaining cyclic extra fields', () => {
    const node = parseMarkdownFile('content/policy.md', doc(
      '{classification: public, sourcePolicyRef: &ref {kind: http, href: "https://example.test/policy", extra: *ref}}',
    ));
    expect(node.access).toEqual({
      classification: 'public',
      sourcePolicyRef: { kind: 'http', href: 'https://example.test/policy' },
    });
    expect(isAccessWithheld(node)).toBe(false);
    expect(() => stableStringify([node])).not.toThrow();
  });

  it('warns with the file name when a label is not recognized', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const access of ['resticted', '[restricted]', 'private']) {
        expect(isAccessWithheld(parseMarkdownFile('content/typo.md', doc(access)))).toBe(true);
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('content/typo.md'));
      }
      warn.mockClear();
      for (const access of ['restricted', 'internal', 'public', '{ visibility: private }', 'unknown', '']) {
        parseMarkdownFile('content/fine.md', doc(access));
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('reads the label of a document that starts with a byte-order mark', () => {
    expect(isAccessWithheld(parseMarkdownFile('content/bom.md', `\uFEFF${doc('restricted')}`))).toBe(true);
  });
});

describe('parseAccessLabel — untrusted frontmatter sanitizing', () => {
  it('keeps only well-typed fields', () => {
    expect(
      parseAccessLabel({
        classification: 'restricted',
        visibility: 42,
        labels: ['pii', 7, ''],
        extra: 'dropped',
      }),
    ).toEqual({ classification: 'restricted', labels: ['pii'] });
  });

  it('returns undefined for non-objects and empty labels', () => {
    expect(parseAccessLabel(undefined)).toBeUndefined();
    expect(parseAccessLabel('restricted')).toBeUndefined();
    expect(parseAccessLabel(['restricted'])).toBeUndefined();
    expect(parseAccessLabel({})).toBeUndefined();
    expect(parseAccessLabel({ classification: '  ' })).toBeUndefined();
  });
});
