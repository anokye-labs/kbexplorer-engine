import { describe, it, expect } from 'vitest';
import { buildContentModel } from '../builder';
import { urnLocalId } from '../schema-reader';
import type { KBEdge, KBNode } from '@anokye-labs/kbexplorer-core';
import { loadFixtureSource } from './fixtures';

// Canonical identity URNs (node.identity). Since #445 / AF-003 the node `id`
// is the DISTINCT local key `urnLocalId(urn)` (the URN sans `kg://`), and
// edges/connections reference nodes by that local id.
const ADA = 'kg://anokye-labs/people/ada';
const BEN = 'kg://anokye-labs/people/ben';
const CTO = 'kg://anokye-labs/people/cto';
const GUIDE = 'kg://anokye-labs/squads/product/reader-guide';
const SYNC = 'kg://anokye-labs/squads/platform/live-sync';
const WS = 'kg://anokye-labs/workstreams/product/content-discovery';
const PRIO = 'kg://anokye-labs/priorities/p0-latency';
const MISSION = 'kg://anokye-labs/missions/product/q1-uplift';
const CYCLE = 'kg://anokye-labs/cycles/cycle-2';

const lid = urnLocalId;

const source = loadFixtureSource();
const graph = buildContentModel(source);

const nodeMap = new Map(graph.nodes.map(n => [n.id, n]));
// Look up a node by its canonical URN (via the deterministic local-id mapping).
const node = (urn: string): KBNode => {
  const n = nodeMap.get(lid(urn));
  if (!n) throw new Error(`node not found: ${urn}`);
  return n;
};
const hasEdge = (from: string, to: string, relation: string): boolean =>
  graph.edges.some((e: KBEdge) => e.from === lid(from) && e.to === lid(to) && e.relation === relation);
const conn = (from: string, to: string, relation: string): boolean =>
  node(from).connections.some(c => c.to === lid(to) && c.relation === relation);

describe('content-model builder — node emission (T2.2 / #161)', () => {
  it('emits a JSON-LD node per entity (kind from @type, not the path)', () => {
    const ada = node(ADA);
    expect(ada.entityType).toBe('person');
    expect(ada.display).toBe('entity');
    expect(ada.cluster).toBe('person');
    expect(ada.identity).toBe(ADA);
    expect(ada.source).toEqual({ type: 'structured', entityType: 'person', ref: 'ada' });
    expect(ada.title).toBe('Ada Okonkwo');
    expect(ada.provider).toBe('content-model');
  });

  it('emits a local display id DISTINCT from the canonical identity URN (#445 / AF-003)', () => {
    const ada = node(ADA);
    expect(ada.id).toBe('anokye-labs/people/ada');
    expect(ada.identity).toBe(ADA);
    expect(ada.id).not.toBe(ada.identity);
    // The mapping is deterministic and recoverable from the URN alone.
    expect(ada.id).toBe(urnLocalId(ADA));
  });

  it('builds a JSON-LD envelope whose @id reuses the identity URN and @type is the kind', () => {
    const ada = node(ADA);
    expect(ada.jsonld?.['@id']).toBe(ADA);
    expect(ada.jsonld?.['@type']).toBe('person');
    // URN bases come from the JSON-LD context (never hardcoded)
    const ctx = ada.jsonld?.['@context'] as Record<string, unknown>;
    expect(ctx.person).toBe('kg://anokye-labs/people/');
  });

  it('keeps `data` a verbatim copy of the parsed record (reversible mapping)', () => {
    const ada = node(ADA);
    expect(ada.data).toEqual({
      '@type': 'person',
      id: 'ada',
      alias: 'aokonkwo',
      name: 'Ada Okonkwo',
      role: 'Engineering Lead',
      email: 'ada@example.com',
      manager: 'cto',
      knowledgeAreas: ['graph engines', 'TypeScript'],
    });
    // lifecycle band is surfaced in the LD envelope, NOT in `data`
    expect(ada.data?.lifecycle).toBeUndefined();
    expect(ada.jsonld?.lifecycle).toBe('durable');
  });

  it('merges a companion markdown body into the node content', () => {
    const guide = node(GUIDE);
    expect(guide.rawContent).toContain('Reader Guide owns');
    expect(guide.content).toContain('<');
  });

  it('attaches the underlying source-of-truth file (path + raw + format) for PR write-back (F5 / #152)', () => {
    const ada = node(ADA);
    expect(ada.sourceFile).toEqual({
      path: 'content-model/people/ada.yaml',
      raw: source.files['people/ada.yaml'],
      format: 'yaml',
    });
    // unresolved stubs have no file to edit
    expect(node(CTO).sourceFile).toBeUndefined();
  });
});

describe('content-model builder — org detection (T2.2 / #161)', () => {
  it('places default-org entities flat and still carries the org segment in the URN', () => {
    expect(nodeMap.has(lid(GUIDE))).toBe(true); // squads/reader-guide.yaml → product (default)
  });
  it('places non-default-org entities in a per-org subdir reflected in the URN', () => {
    expect(nodeMap.has(lid(SYNC))).toBe(true); // squads/platform/live-sync.yaml → platform
  });
  it('omits the org segment for authority-scoped kinds', () => {
    expect(nodeMap.has(lid(ADA))).toBe(true);
    expect(nodeMap.has(lid(PRIO))).toBe(true);
    expect(nodeMap.has(lid(CYCLE))).toBe(true);
  });
});

describe('content-model builder — FK edge resolution (T2.3 / #162)', () => {
  it('resolves a scalar FK (workstream → priority)', () => {
    expect(hasEdge(WS, PRIO, 'has-priority')).toBe(true);
  });

  it('resolves an array FK (squad → each member person)', () => {
    expect(hasEdge(GUIDE, ADA, 'staffs')).toBe(true);
    expect(hasEdge(GUIDE, BEN, 'staffs')).toBe(true);
  });

  it('resolves an alias FK (squad.dri → person by alias handle)', () => {
    expect(hasEdge(GUIDE, ADA, 'leads')).toBe(true); // dri: aokonkwo → ada
    expect(hasEdge(SYNC, BEN, 'leads')).toBe(true); // dri: bcarter → ben
  });

  it('resolves a composite FK (<cycle>:<squad> → two typed legs)', () => {
    expect(hasEdge(MISSION, CYCLE, 'structural')).toBe(true);
    expect(hasEdge(MISSION, GUIDE, 'structural')).toBe(true);
  });

  it('stubs an unresolved ref and records a diagnostic', () => {
    expect(hasEdge(ADA, CTO, 'reports-to')).toBe(true); // ada.manager: cto (no such person)
    const cto = node(CTO);
    expect(cto.data?.unresolved).toBe(true);
    expect(graph.diagnostics.some(d => d.code === 'unresolved-ref' && d.ref === CTO)).toBe(true);
  });

  it('resolves a normal manager FK (ben → ada)', () => {
    expect(hasEdge(BEN, ADA, 'reports-to')).toBe(true);
  });

  it('attaches relationships as connections on the source node so buildGraph renders them', () => {
    expect(conn(GUIDE, ADA, 'staffs')).toBe(true);
    expect(conn(GUIDE, WS, 'structural')).toBe(true);
  });
});

describe('content-model builder — derived + deprecated (T2.3 / #162)', () => {
  it('computes a derived shared-target edge (squads sharing a workstream), deduped', () => {
    const derived = graph.edges.filter(e => e.relation === 'derived'
      && [e.from, e.to].includes(lid(GUIDE)) && [e.from, e.to].includes(lid(SYNC)));
    expect(derived.length).toBe(1); // undirected: stored once
  });

  it('resolves a deprecated FK but tags it `deprecated`', () => {
    expect(hasEdge(GUIDE, BEN, 'deprecated')).toBe(true); // legacyOwner: bcarter → ben
  });
});

describe('content-model builder — safe no-op when absent', () => {
  it('returns empty results when no source is present', () => {
    expect(buildContentModel(null)).toEqual({ nodes: [], edges: [], diagnostics: [] });
    expect(buildContentModel({ root: 'x', files: {} })).toEqual({ nodes: [], edges: [], diagnostics: [] });
  });
});
