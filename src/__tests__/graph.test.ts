import { describe, it, expect, vi } from 'vitest';
import { buildGraph, getNodeDegrees, getHubNodeId, getEdgeDescription } from '../graph';
import type { KBNode, KBGraph, Cluster, Connection } from '@anokye-labs/kbexplorer-core';
import { EDGE_TYPE_WEIGHTS } from '../edge-weights';
import { trimGraphToLimits } from '../graph';

// ── Helpers ────────────────────────────────────────────────

function makeNode(id: string, overrides: Partial<KBNode> = {}): KBNode {
  return {
    id,
    title: id,
    cluster: 'default',
    content: '',
    rawContent: '',
    connections: [],
    source: { type: 'authored', file: `content/${id}.md` },
    ...overrides,
  };
}

function conn(to: string, extra: Partial<Connection> = {}): Connection {
  return { to, description: `links to ${to}`, ...extra };
}

const clusters: Cluster[] = [
  { id: 'default', name: 'Default', color: '#ccc' },
  { id: 'engine', name: 'Engine', color: '#f00' },
];

// ── buildGraph ─────────────────────────────────────────────

describe('buildGraph', () => {
  it('produces edges, clusters, and related from connected nodes', () => {
    const nodes = [
      makeNode('a', { connections: [conn('b'), conn('c')] }),
      makeNode('b', { connections: [conn('c')] }),
      makeNode('c'),
    ];
    const graph = buildGraph(nodes, clusters);

    expect(graph.nodes).toHaveLength(3);
    expect(graph.clusters).toBe(clusters);
    // a→b, a→c, b→c
    expect(graph.edges.length).toBe(3);
    expect(graph.related).toBeDefined();
    // 'a' should list b and c as related
    expect(graph.related['a']!).toEqual(expect.arrayContaining(['b', 'c']));
  });

  describe('connections by address', () => {
    const edgesOf = (nodes: KBNode[], identity?: Parameters<typeof buildGraph>[2]) =>
      buildGraph(nodes, clusters, identity).edges.map(e => `${e.from}>${e.to}`);
    const from = (to: string) => makeNode('a', { connections: [conn(to, { relation: 'leads' })] });

    it.each([
      ['an identity', 'kg://docs/t', { identity: 'kg://docs/t' }, undefined],
      ['an authored identity', 'urn://x/t', { identity: 'urn://x/t' }, undefined],
      ['a canonical authored identity', 'urn:content:target', { identity: 'urn:content:target' }, undefined],
      ['an id behind the default scheme', 'kg://target', {}, undefined],
      ['an id behind the configured scheme', 'org-kb://target', {}, { scheme: 'org-kb' }],
      ['an id behind the configured authority', 'kg://docs/target', {}, { authority: 'docs' }],
      ['an id behind a source authority', 'kg://dir/target', {}, { sourceAuthorities: { people: 'dir' } }],
    ])('resolves %s', (_name, to, overrides, identity) => {
      const nodes = [from(to), makeNode('target', overrides)];
      expect(edgesOf(nodes, identity)).toEqual(['a>target']);
      expect(nodes[0]!.connections[0]).toMatchObject({ to: 'target', relation: 'leads' });
    });

    it('prefers a node whose id is the address itself', () => {
      const nodes = [from('kg://target'), makeNode('target'), makeNode('kg://target')];
      expect(buildGraph(nodes, clusters).edges).toContainEqual(
        expect.objectContaining({ from: 'a', to: 'kg://target', source: 'frontmatter' }),
      );
      expect(nodes[0]!.connections[0]!.to).toBe('kg://target');
    });

    it('resolves a canonical identity alongside an address and a plain id', () => {
      const nodes = [
        makeNode('a', { connections: [conn('kg://other'), conn('urn:content:target'), conn('plain')] }),
        makeNode('other'),
        makeNode('target', { identity: 'urn:content:target' }),
        makeNode('plain'),
      ];
      const graph = buildGraph(nodes, clusters);
      expect(graph.edges).toEqual(expect.arrayContaining([
        expect.objectContaining({ from: 'a', to: 'target', source: 'frontmatter' }),
        expect.objectContaining({ from: 'a', to: 'other', source: 'frontmatter' }),
        expect.objectContaining({ from: 'a', to: 'plain', source: 'frontmatter' }),
      ]));
      expect(nodes[0]!.connections.map(c => c.to)).toEqual(['other', 'target', 'plain']);
    });

    it('prefers an exact node id over a canonical identity match', () => {
      const nodes = [from('urn:content:target'), makeNode('target', { identity: 'urn:content:target' }), makeNode('urn:content:target')];
      expect(buildGraph(nodes, clusters).edges).toContainEqual(
        expect.objectContaining({ from: 'a', to: 'urn:content:target', source: 'frontmatter' }),
      );
      expect(nodes[0]!.connections[0]!.to).toBe('urn:content:target');
    });

    it.each(['kg://missing', 'other://target', 'kg://docs/target', 'urn:content:missing', 'URN:content:missing'])('reports %s, which names no node', to => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const nodes = [from(to), makeNode('target')];
      expect(buildGraph(nodes, clusters).edges.every(e => e.source === 'inferred')).toBe(true);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`"a" links to "${to}"`));
      warn.mockRestore();
    });

    it('stays quiet about web and file URLs and plain ids', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (const to of ['https://target', 'HTTP://x.dev', 'file:///x', 'missing']) buildGraph([from(to)], clusters);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it.each(['kg://target', 'urn:content:target'])('does not link to a withheld node via %s', to => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(edgesOf([from(to), makeNode('target', { identity: to, access: { classification: 'restricted' } })])).toEqual([]);
      warn.mockRestore();
    });

    const restricted = { classification: 'restricted' } as const;

    it.each([
      ['identity', 'secret', 'kg://target', 'kg://target', undefined],
      ['id', 'kg://target', undefined, 'kg://target', undefined],
      ['id behind an authority', 'docs/target', undefined, 'kg://docs/target', { authority: 'docs' }],
    ])('does not redirect a link away from the %s of a withheld node', (_name, id, owned, to, identity) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const nodes = [
        from(to),
        makeNode(id, { ...(owned ? { identity: owned } : {}), access: restricted }),
        makeNode('target', { identity: 'urn:content:target' }),
      ];
      expect(buildGraph(nodes, clusters, identity).edges.every(e => e.source === 'inferred')).toBe(true);
      expect(nodes[0]!.connections[0]!.to).toBe(to);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`"a" links to "${to}"`));
      warn.mockRestore();
    });

    it.each([
      ['a different id', 'secret'],
      ['the address as its id', 'kg://shared'],
    ])('links to the visible owner of an identity shared with a withheld node that has %s', (_name, id) => {
      const nodes = [
        from('kg://shared'),
        makeNode(id, { identity: 'kg://shared', access: restricted }),
        makeNode('target', { identity: 'kg://shared' }),
      ];
      expect(buildGraph(nodes, clusters).edges).toContainEqual(
        expect.objectContaining({ from: 'a', to: 'target', source: 'frontmatter' }),
      );
      expect(nodes[0]!.connections[0]!.to).toBe('target');
    });
  });

  it('stamps the resolved layer onto each node', () => {
    const nodes = [
      makeNode('file-node', { source: { type: 'file', path: 'src/file.ts' } }),
      makeNode('content-node', { source: { type: 'authored', file: 'content/guide.md' }, entityType: 'section' }),
      makeNode('work-node', { source: { type: 'release', tag: 'v1.0.0', prerelease: false } }),
    ];
    const graph = buildGraph(nodes, clusters);

    expect(graph.nodes[0]?.layer).toBe('file');
    expect(graph.nodes[1]?.layer).toBe('content');
    expect(graph.nodes[2]?.layer).toBe('work');
  });

  it('overwrites any pre-existing layer value with the resolved layer', () => {
    const node = makeNode('legacy-layer', {
      layer: 'work',
      source: { type: 'file', path: 'src/legacy.ts' },
    });

    const graph = buildGraph([node], clusters);

    expect(graph.nodes[0]?.layer).toBe('file');
  });

  it('connects orphan nodes via inferred edges', () => {
    const nodes = [
      makeNode('hub', { connections: [conn('linked')] }),
      makeNode('linked'),
      makeNode('orphan'),
    ];
    const graph = buildGraph(nodes, clusters);

    // orphan should now have an inferred edge
    const orphanEdge = graph.edges.find(
      e => e.from === 'orphan' || e.to === 'orphan',
    );
    expect(orphanEdge).toBeDefined();
    expect(orphanEdge!.type).toBe('related');
    expect(orphanEdge!.source).toBe('inferred');
  });

  it('connects orphan to same-cluster sibling when available', () => {
    const nodes = [
      makeNode('hub', { cluster: 'engine', connections: [conn('sibling')] }),
      makeNode('sibling', { cluster: 'engine' }),
      makeNode('orphan', { cluster: 'engine' }),
    ];
    const graph = buildGraph(nodes, clusters);

    const orphanEdge = graph.edges.find(e => e.to === 'orphan');
    expect(orphanEdge).toBeDefined();
    // Should connect to a same-cluster sibling, not necessarily the hub
    expect(['hub', 'sibling']).toContain(orphanEdge!.from);
  });

  it('never emits a self-loop when reconnecting orphans in an all-orphan graph', () => {
    // Every node is an orphan (no resolvable connections), so the hub
    // degenerates to the first node — which is itself an orphan. Reconnection
    // must not produce a spurious `X -related-> X` self-loop (regression: a
    // content-only FileSystemSource build where each authored node's only
    // connection is a suppressed `derived_from` file-tree edge).
    const nodes = [
      makeNode('alpha', { cluster: 'docs' }),
      makeNode('beta', { cluster: 'docs' }),
    ];
    const graph = buildGraph(nodes, clusters);

    for (const e of graph.edges) {
      expect(e.from).not.toBe(e.to);
    }
    // A single isolated node has no one to anchor to and stays edgeless
    // rather than pointing at itself.
    const solo = buildGraph([makeNode('only', { cluster: 'docs' })], clusters);
    expect(solo.edges).toHaveLength(0);
  });

  it('handles empty node list', () => {
    const graph = buildGraph([], clusters);

    expect(graph.nodes).toHaveLength(0);
    expect(graph.edges).toHaveLength(0);
    expect(graph.related).toEqual({});
  });

  it('ignores connections to non-existent nodes', () => {
    const nodes = [
      makeNode('a', { connections: [conn('missing')] }),
      makeNode('b', { connections: [conn('a')] }),
    ];
    const graph = buildGraph(nodes, clusters);

    // Only a→b edge exists; 'missing' target is dropped
    const missingEdge = graph.edges.find(e => e.from === 'a' && e.to === 'missing');
    expect(missingEdge).toBeUndefined();
    expect(graph.edges.some(e =>
      (e.from === 'a' && e.to === 'b') || (e.from === 'b' && e.to === 'a'),
    )).toBe(true);
  });
});

// ── buildEdges (tested via buildGraph) ─────────────────────

describe('buildEdges (via buildGraph)', () => {
  it('creates edges with correct type and weight from frontmatter connections', () => {
    const nodes = [
      makeNode('a', {
        connections: [conn('b', { type: 'imports', weight: 4 })],
      }),
      makeNode('b'),
    ];
    const graph = buildGraph(nodes, clusters);
    const edge = graph.edges.find(e => e.from === 'a' && e.to === 'b');

    expect(edge).toBeDefined();
    expect(edge!.type).toBe('imports');
    expect(edge!.weight).toBe(4);
    expect(edge!.source).toBe('frontmatter');
  });

  it('defaults edge type to references and uses EDGE_TYPE_WEIGHTS', () => {
    const nodes = [
      makeNode('a', { connections: [conn('b')] }),
      makeNode('b'),
    ];
    const graph = buildGraph(nodes, clusters);
    const edge = graph.edges.find(e => e.from === 'a' && e.to === 'b');

    expect(edge!.type).toBe('references');
    expect(edge!.weight).toBe(EDGE_TYPE_WEIGHTS.references);
  });

  it('creates parent→child contains edges', () => {
    const nodes = [
      makeNode('parent'),
      makeNode('child', { parent: 'parent' }),
    ];
    const graph = buildGraph(nodes, clusters);
    const edge = graph.edges.find(e => e.type === 'contains');

    expect(edge).toBeDefined();
    expect(edge!.from).toBe('parent');
    expect(edge!.to).toBe('child');
    expect(edge!.weight).toBe(EDGE_TYPE_WEIGHTS.contains);
  });

  it('deduplicates repeated edges with the same direction, type, and relation', () => {
    const nodes = [
      makeNode('a', { connections: [conn('b'), conn('b')] }),
      makeNode('b'),
    ];
    const graph = buildGraph(nodes, clusters);

    const abEdges = graph.edges.filter(e => e.from === 'a' && e.to === 'b');
    expect(abEdges).toHaveLength(1);
  });

  it('preserves parallel edges when type or relation differs', () => {
    const nodes = [
      makeNode('a', {
        connections: [
          conn('b', { type: 'references', relation: 'structural', description: 'Structurally references b' }),
          conn('b', { type: 'imports', relation: 'derived', description: 'Imports b' }),
          conn('b', { type: 'references', relation: 'tracked-in', description: 'Tracked in b' }),
        ],
      }),
      makeNode('b'),
    ];
    const graph = buildGraph(nodes, clusters);

    const abEdges = graph.edges.filter(e => e.from === 'a' && e.to === 'b');
    expect(abEdges).toHaveLength(3);
    expect(abEdges.map(e => `${e.type}:${e.relation}`).sort()).toEqual([
      'imports:derived',
      'references:structural',
      'references:tracked-in',
    ]);
  });

  it('preserves opposite-direction relationships as distinct directed edges', () => {
    const nodes = [
      makeNode('a', { connections: [conn('b', { relation: 'reports-to' })] }),
      makeNode('b', { connections: [conn('a', { relation: 'staffs' })] }),
    ];
    const graph = buildGraph(nodes, clusters);

    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: 'a', to: 'b', relation: 'reports-to' }),
      expect.objectContaining({ from: 'b', to: 'a', relation: 'staffs' }),
    ]));
  });

  it('deduplicates matching parent contains edges while preserving distinct relation edges', () => {
    const nodes = [
      makeNode('parent', {
        connections: [
          conn('child', { type: 'contains', description: 'Explicit contains' }),
          conn('child', { type: 'contains', relation: 'tracked-in', description: 'Tracked hierarchy' }),
        ],
      }),
      makeNode('child', { parent: 'parent' }),
    ];
    const graph = buildGraph(nodes, clusters);

    const containsEdges = graph.edges.filter(e => e.from === 'parent' && e.to === 'child' && e.type === 'contains');
    expect(containsEdges).toHaveLength(2);
    expect(containsEdges.filter(e => !e.relation)).toHaveLength(1);
    expect(containsEdges.some(e => e.relation === 'tracked-in')).toBe(true);
  });
});

// ── computeRelated (tested via buildGraph) ─────────────────

describe('computeRelated (via buildGraph)', () => {
  it('returns related node IDs ranked by edge weight', () => {
    const nodes = [
      makeNode('a', {
        connections: [
          conn('b', { type: 'contains', weight: EDGE_TYPE_WEIGHTS.contains }),
          conn('c', { type: 'mentions', weight: EDGE_TYPE_WEIGHTS.mentions }),
        ],
      }),
      makeNode('b'),
      makeNode('c'),
    ];
    const graph = buildGraph(nodes, clusters);

    // 'a' should list b before c (contains=5 > mentions=0.5)
    expect(graph.related['a']![0]).toBe('b');
    expect(graph.related['a']![1]).toBe('c');
  });

  it('uses the strongest parallel edge when ranking related nodes', () => {
    const nodes = [
      makeNode('a', {
        connections: [
          conn('b', { type: 'mentions', weight: EDGE_TYPE_WEIGHTS.mentions }),
          conn('b', { type: 'contains', relation: 'structural', weight: EDGE_TYPE_WEIGHTS.contains }),
          conn('c', { type: 'references', weight: EDGE_TYPE_WEIGHTS.references }),
        ],
      }),
      makeNode('b'),
      makeNode('c'),
    ];
    const graph = buildGraph(nodes, clusters);

    expect(graph.related['a']![0]).toBe('b');
    expect(graph.related['a']![1]).toBe('c');
  });

  it('caps related list at 12 entries', () => {
    const targets = Array.from({ length: 15 }, (_, i) => makeNode(`n${i}`));
    const connections = targets.map(t => conn(t.id));
    const hub = makeNode('hub', { connections });
    const nodes = [hub, ...targets];
    const graph = buildGraph(nodes, clusters);

    expect(graph.related['hub']!.length).toBeLessThanOrEqual(12);
  });
});

// ── getNodeDegrees ─────────────────────────────────────────

describe('getNodeDegrees', () => {
  it('counts connections per node correctly', () => {
    const nodes = [
      makeNode('a', { connections: [conn('b'), conn('c')] }),
      makeNode('b'),
      makeNode('c'),
    ];
    const graph = buildGraph(nodes, clusters);
    const degrees = getNodeDegrees(graph);

    expect(degrees.get('a')).toBe(2); // a→b, a→c
    expect(degrees.get('b')).toBe(1); // from a
    expect(degrees.get('c')).toBe(1); // from a
  });

  it('returns zero for isolated nodes', () => {
    const graph: KBGraph = {
      nodes: [makeNode('lonely')],
      edges: [],
      clusters: [],
      related: {},
    };
    const degrees = getNodeDegrees(graph);
    expect(degrees.get('lonely')).toBe(0);
  });
});

// ── getHubNodeId ───────────────────────────────────────────

describe('getHubNodeId', () => {
  it('prefers readme over everything', () => {
    const graph: KBGraph = {
      nodes: [
        makeNode('readme'),
        makeNode('overview'),
        makeNode('popular', { connections: [conn('readme'), conn('overview')] }),
      ],
      edges: [
        { from: 'popular', to: 'readme', type: 'references', description: '', source: 'frontmatter', weight: 2 },
        { from: 'popular', to: 'overview', type: 'references', description: '', source: 'frontmatter', weight: 2 },
      ],
      clusters: [],
      related: {},
    };
    expect(getHubNodeId(graph)).toBe('readme');
  });

  it('prefers overview when no readme exists', () => {
    const graph: KBGraph = {
      nodes: [makeNode('overview'), makeNode('other')],
      edges: [],
      clusters: [],
      related: {},
    };
    expect(getHubNodeId(graph)).toBe('overview');
  });

  it('falls back to highest-degree node', () => {
    const nodes = [
      makeNode('a', { connections: [conn('b'), conn('c')] }),
      makeNode('b'),
      makeNode('c'),
    ];
    const graph = buildGraph(nodes, clusters);
    expect(getHubNodeId(graph)).toBe('a');
  });

  it('returns null for empty graph', () => {
    const graph: KBGraph = {
      nodes: [],
      edges: [],
      clusters: [],
      related: {},
    };
    expect(getHubNodeId(graph)).toBeNull();
  });
});

// ── getEdgeDescription ─────────────────────────────────────

describe('getEdgeDescription', () => {
  it('finds edge description regardless of direction', () => {
    const graph: KBGraph = {
      nodes: [makeNode('x'), makeNode('y')],
      edges: [
        { from: 'x', to: 'y', type: 'references', description: 'x refs y', source: 'frontmatter', weight: 2 },
      ],
      clusters: [],
      related: {},
    };
    expect(getEdgeDescription(graph, 'x', 'y')).toBe('x refs y');
    expect(getEdgeDescription(graph, 'y', 'x')).toBe('x refs y');
  });

  it('returns undefined when no edge exists', () => {
    const graph: KBGraph = {
      nodes: [makeNode('x'), makeNode('y')],
      edges: [],
      clusters: [],
      related: {},
    };
    expect(getEdgeDescription(graph, 'x', 'y')).toBeUndefined();
  });
});

// ── trimGraphToLimits ──────────────────────────────────────

describe('trimGraphToLimits', () => {

  function makeLargeGraph(nodeCount: number): KBGraph {
    const nodes = Array.from({ length: nodeCount }, (_, i) =>
      makeNode(`n${i}`, { cluster: `c${i % 3}` })
    );
    // Hub node
    nodes.push(makeNode('readme', { cluster: 'c0' }));
    // Connect every node to readme
    const edges = nodes.filter(n => n.id !== 'readme').map(n => ({
      from: 'readme', to: n.id, type: 'references' as const,
      description: '', source: 'frontmatter' as const, weight: 2,
    }));
    const related: Record<string, string[]> = {
      readme: nodes.filter(n => n.id !== 'readme').map(n => n.id),
    };
    return {
      nodes,
      edges,
      clusters: [
        { id: 'c0', name: 'C0', color: '#f00' },
        { id: 'c1', name: 'C1', color: '#0f0' },
        { id: 'c2', name: 'C2', color: '#00f' },
      ],
      related,
    };
  }

  it('returns graph unchanged when under limits', () => {
    const graph = makeLargeGraph(10);
    const result = trimGraphToLimits(graph, null, 50, 100);
    expect(result.trimmed).toBe(false);
    expect(result.graph.nodes.length).toBe(graph.nodes.length);
  });

  it('caps nodes at maxNodes', () => {
    const graph = makeLargeGraph(80);
    const result = trimGraphToLimits(graph, null, 20, 100);
    expect(result.trimmed).toBe(true);
    expect(result.graph.nodes.length).toBeLessThanOrEqual(20);
    expect(result.totalNodes).toBe(81); // 80 + readme
  });

  it('always keeps hub node (readme)', () => {
    const graph = makeLargeGraph(80);
    const result = trimGraphToLimits(graph, null, 20, 100);
    expect(result.graph.nodes.some(n => n.id === 'readme')).toBe(true);
  });

  it('always keeps current node', () => {
    const graph = makeLargeGraph(80);
    const result = trimGraphToLimits(graph, 'n75', 20, 100);
    expect(result.graph.nodes.some(n => n.id === 'n75')).toBe(true);
  });

  it('keeps all edges between visible nodes (no edge cap)', () => {
    const graph = makeLargeGraph(80);
    const result = trimGraphToLimits(graph, null, 20, Infinity);
    // All edges between kept nodes should be present
    const keptIds = new Set(result.graph.nodes.map(n => n.id));
    const expectedEdges = graph.edges.filter(e => keptIds.has(e.from) && keptIds.has(e.to));
    expect(result.graph.edges.length).toBe(expectedEdges.length);
  });

  it('maintains at least 1 node per cluster', () => {
    const graph = makeLargeGraph(80);
    const result = trimGraphToLimits(graph, null, 20, 100);
    const clusterIds = new Set(result.graph.nodes.map(n => n.cluster));
    // All 3 clusters should be represented
    expect(clusterIds.has('c0')).toBe(true);
    expect(clusterIds.has('c1')).toBe(true);
    expect(clusterIds.has('c2')).toBe(true);
  });

  it('rebuilds related map for trimmed nodes only', () => {
    const graph = makeLargeGraph(80);
    const result = trimGraphToLimits(graph, null, 20, 100);
    const nodeIds = new Set(result.graph.nodes.map(n => n.id));
    for (const [, related] of Object.entries(result.graph.related)) {
      for (const rid of related) {
        expect(nodeIds.has(rid)).toBe(true);
      }
    }
  });
});

// ── cross-provider id collision warning (AF-019 cheap slice, #445) ──

describe('buildGraph — cross-provider id collision warning', () => {
  it('warns when two providers produce the same node id', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      buildGraph(
        [
          makeNode('readme', { provider: 'work' }),
          makeNode('readme', { provider: 'structural' }),
        ],
        clusters,
      );
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]![0]);
      expect(message).toContain('cross-provider id collision');
      expect(message).toContain('"readme"');
      expect(message).toContain('"work"');
      expect(message).toContain('"structural"');
    } finally {
      warn.mockRestore();
    }
  });

  it('does not warn for unique ids or same-provider duplicates', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      buildGraph(
        [
          makeNode('a', { provider: 'work' }),
          makeNode('b', { provider: 'structural' }),
          // same-provider duplicate: out of scope for the cross-provider slice
          makeNode('c', { provider: 'work' }),
          makeNode('c', { provider: 'work' }),
          // both unlabeled: same '(none)' bucket, not cross-provider
          makeNode('d'),
          makeNode('d'),
        ],
        clusters,
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
