import { describe, expect, it, vi } from 'vitest';
import type {
  GraphStore,
  GraphStoreCacheKey,
  GraphStoreEntry,
  GraphStoreInvalidation,
  GraphStoreWrite,
  KBConfig,
  KBNode,
} from '@anokye-labs/kbexplorer-core';
import { ProviderRegistry, type GraphProvider, type ProviderResult } from '../../providers';
import { orchestrateWithProviderResultStore } from '../store-orchestrator';
import { GRAPH_STORE_DERIVATION_VERSION, hashProviderResultPrefix } from '../fingerprint';

const key: GraphStoreCacheKey = {
  scope: 'provider-result',
  providerId: 'provider-pipeline',
  sourceId: 'test',
  variant: 'test',
  contentHash: { algorithm: 'sha256', digest: 'abc', encoding: 'hex' },
};

const config = {
  clusters: {
    default: { name: 'Default', color: '#ccc' },
  },
} as unknown as KBConfig;

function node(id: string): KBNode {
  return {
    id,
    title: id,
    cluster: 'default',
    content: '',
    rawContent: '',
    connections: [],
    source: { type: 'readme' },
  };
}

class MemoryGraphStore implements GraphStore<ProviderResult> {
  entries = new Map<string, GraphStoreEntry<ProviderResult>>();
  putCount = 0;

  async get(key: GraphStoreCacheKey): Promise<GraphStoreEntry<ProviderResult> | undefined> {
    return this.entries.get(`${key.providerId}:${key.contentHash.digest}`);
  }

  async put(entry: GraphStoreWrite<ProviderResult>): Promise<void> {
    this.putCount++;
    this.entries.set(`${entry.key.providerId}:${entry.key.contentHash.digest}`, {
      ...entry,
      createdAt: entry.createdAt ?? 'created',
      updatedAt: entry.updatedAt ?? 'updated',
    });
  }

  async delete(key: GraphStoreCacheKey): Promise<boolean> {
    return this.entries.delete(`${key.providerId}:${key.contentHash.digest}`);
  }

  async invalidate(match: GraphStoreInvalidation): Promise<number> {
    let deleted = 0;
    for (const [cacheKey, entry] of this.entries) {
      if (
        (!match.scope || match.scope === entry.key.scope) &&
        (!match.providerId || match.providerId === entry.key.providerId) &&
        (!match.sourceId || match.sourceId === entry.key.sourceId) &&
        (!match.variant || match.variant === entry.key.variant) &&
        (!match.contentHash || match.contentHash.digest === entry.key.contentHash.digest)
      ) {
        this.entries.delete(cacheKey);
        deleted++;
      }
    }
    return deleted;
  }
}

class CountingProvider implements GraphProvider {
  id: string;
  name = 'Counting';
  calls = 0;
  value: string;

  constructor(id = 'counting', value = 'from-provider') {
    this.id = id;
    this.value = value;
  }

  async resolve(): Promise<ProviderResult> {
    this.calls++;
    return { nodes: [node(this.value)], edges: [] };
  }
}

function keyFor(providerId: string, digest = providerId): GraphStoreCacheKey {
  return {
    ...key,
    providerId,
    contentHash: { algorithm: 'sha256', digest, encoding: 'hex' },
  };
}

describe('orchestrateWithProviderResultStore', () => {
  it.each(['custom', 'kg'])('retains withheld identity ownership while resolving %s addresses from cached nodes', async scheme => {
    const registry = new ProviderRegistry();
    registry.register(new CountingProvider());
    const store = new MemoryGraphStore();
    store.entries.set('counting:counting', {
      key: keyFor('counting'),
      value: {
        nodes: [
          { ...node('open'), connections: [
            { to: 'kg://target', description: 'restricted target' },
            { to: `${scheme}://docs/other`, description: 'public target' },
          ] },
          { ...node('secret'), identity: 'kg://target', cluster: 'secret-project', access: { classification: 'restricted' } },
          node('target'),
          node('other'),
        ],
        edges: [],
      },
    });
    const addressingConfig = { ...config, identity: { scheme, authority: 'docs' } };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const graph = await orchestrateWithProviderResultStore(
        registry, addressingConfig, { readme: null }, store, async providerId => keyFor(providerId), [],
      );
      expect(graph.nodes.find(n => n.id === 'open')?.connections.map(c => c.to)).toEqual(['kg://target', 'other']);
      expect(graph.edges).toEqual(expect.arrayContaining([expect.objectContaining({ from: 'open', to: 'other', source: 'frontmatter' })]));
      expect(graph.edges.some(e => e.from === 'open' && e.to === 'target' && e.source === 'frontmatter')).toBe(false);
      expect(graph.clusters.map(c => c.id)).not.toContain('secret-project');
    } finally {
      warn.mockRestore();
    }
  });

  it('does not expose a withheld cached node cluster', async () => {
    const provider = new CountingProvider();
    const registry = new ProviderRegistry();
    registry.register(provider);
    const store = new MemoryGraphStore();
    store.entries.set('counting:counting', {
      key: keyFor('counting'),
      value: {
        nodes: [
          {
            ...node('secret-cache'),
            cluster: 'secret-project',
            access: { classification: 'restricted' },
          },
          node('open-cache'),
        ],
        edges: [],
      },
    });

    const graph = await orchestrateWithProviderResultStore(
      registry,
      config,
      { readme: null },
      store,
      async providerId => keyFor(providerId),
    );

    expect(provider.calls).toBe(0);
    expect(graph.nodes.map(n => n.id)).toEqual(['open-cache']);
    expect(graph.clusters.map(c => c.id)).not.toContain('secret-project');
  });

  it('returns cached provider results without running providers', async () => {
    const provider = new CountingProvider();
    const registry = new ProviderRegistry();
    registry.register(provider);
    const store = new MemoryGraphStore();
    store.entries.set('counting:counting', {
      key: keyFor('counting'),
      value: { nodes: [node('from-cache')], edges: [] },
    });

    const graph = await orchestrateWithProviderResultStore(
      registry,
      config,
      { readme: null },
      store,
      async providerId => keyFor(providerId),
    );

    expect(provider.calls).toBe(0);
    expect(graph.nodes.map(n => n.id)).toEqual(['from-cache']);
    expect(store.putCount).toBe(0);
  });

  it('does not pass withheld nodes from a cached prefix to dependent providers', async () => {
    let dependentInput: KBNode[] = [];
    const source: GraphProvider = {
      id: 'source',
      name: 'Source',
      async resolve(): Promise<ProviderResult> {
        throw new Error('The cached source provider should not run');
      },
    };
    const dependent: GraphProvider = {
      id: 'dependent',
      name: 'Dependent',
      dependencies: ['source'],
      async resolve(_config, existingNodes): Promise<ProviderResult> {
        dependentInput = existingNodes;
        return { nodes: [], edges: [] };
      },
    };
    const registry = new ProviderRegistry();
    registry.register(source);
    registry.register(dependent);
    const store = new MemoryGraphStore();
    store.entries.set('source:source', {
      key: keyFor('source'),
      value: {
        nodes: [
          { ...node('secret-cache'), access: { classification: 'restricted' } },
          node('open-cache'),
        ],
        edges: [],
      },
    });

    await orchestrateWithProviderResultStore(
      registry,
      config,
      { readme: null },
      store,
      async providerId => keyFor(providerId),
    );

    expect(dependentInput.map(cachedNode => cachedNode.id)).toEqual(['open-cache']);
  });

  it('misses stale dependent cache entries after restoring a current prefix', async () => {
    const source: GraphProvider = {
      id: 'source',
      name: 'Source',
      async resolve(): Promise<ProviderResult> {
        throw new Error('The cached source provider should not run');
      },
    };
    let dependentCalls = 0;
    let dependentInput: KBNode[] = [];
    const dependent: GraphProvider = {
      id: 'dependent',
      name: 'Dependent',
      dependencies: ['source'],
      async resolve(_config, existingNodes): Promise<ProviderResult> {
        dependentCalls++;
        dependentInput = existingNodes;
        return { nodes: [node('fresh-dependent')], edges: [] };
      },
    };
    const registry = new ProviderRegistry();
    registry.register(source);
    registry.register(dependent);
    const store = new MemoryGraphStore();
    const prefix = [
      { ...node('secret-cache'), access: { classification: 'restricted' } },
      node('open-cache'),
    ];
    const versionedKey = (
      providerId: string,
      version: string,
      previousContentHash?: GraphStoreCacheKey['contentHash'],
    ) => keyFor(providerId, `${version}:${providerId}:${previousContentHash?.digest ?? 'root'}`);
    const currentPrefixKey = versionedKey('source', GRAPH_STORE_DERIVATION_VERSION);
    store.entries.set(`source:${currentPrefixKey.contentHash.digest}`, {
      key: currentPrefixKey,
      value: { nodes: prefix, edges: [] },
    });
    const previousContentHash = await hashProviderResultPrefix('source', prefix);
    const staleDependentKey = versionedKey('dependent', 'template-graph-derivation-v9', previousContentHash);
    store.entries.set(`dependent:${staleDependentKey.contentHash.digest}`, {
      key: staleDependentKey,
      value: { nodes: [...prefix, node('stale-dependent')], edges: [] },
    });

    const graph = await orchestrateWithProviderResultStore(
      registry,
      config,
      { readme: null },
      store,
      async (providerId, previousHash) =>
        versionedKey(providerId, GRAPH_STORE_DERIVATION_VERSION, previousHash),
    );

    expect(dependentCalls).toBe(1);
    expect(dependentInput.map(cachedNode => cachedNode.id)).toEqual(['open-cache']);
    expect(graph.nodes.map(cachedNode => cachedNode.id)).toEqual(['open-cache', 'fresh-dependent']);
  });

  it('runs providers on miss and writes transformed provider results', async () => {
    const provider = new CountingProvider();
    const registry = new ProviderRegistry();
    registry.register(provider);
    const store = new MemoryGraphStore();

    const graph = await orchestrateWithProviderResultStore(
      registry,
      config,
      { readme: null },
      store,
      async providerId => keyFor(providerId),
    );

    expect(provider.calls).toBe(1);
    expect(store.putCount).toBe(1);
    expect(store.entries.get('counting:counting')?.value.nodes.map(n => n.id)).toEqual(['from-provider']);
    expect(graph.nodes.map(n => n.id)).toEqual(['from-provider']);
  });

  it('reuses unchanged provider prefixes and recomputes from the first changed provider onward', async () => {
    const providers = [
      new CountingProvider('files', 'from-files'),
      new CountingProvider('work', 'from-work-v2'),
      new CountingProvider('person', 'from-person-v2'),
    ];
    const registry = new ProviderRegistry();
    for (const provider of providers) registry.register(provider);
    const store = new MemoryGraphStore();
    store.entries.set('files:files', {
      key: keyFor('files'),
      value: { nodes: [node('from-files')], edges: [] },
    });
    store.entries.set('work:work-v1', {
      key: keyFor('work', 'work-v1'),
      value: { nodes: [node('from-files'), node('from-work-v1')], edges: [] },
    });

    const graph = await orchestrateWithProviderResultStore(
      registry,
      config,
      { readme: null },
      store,
      async (providerId) => keyFor(providerId, providerId === 'work' ? 'work-v2' : providerId),
    );

    expect(providers.map(p => p.calls)).toEqual([0, 1, 1]);
    expect(graph.nodes.map(n => n.id)).toEqual(['from-files', 'from-work-v2', 'from-person-v2']);
    expect(store.entries.has('work:work-v2')).toBe(true);
    expect(store.entries.has('person:person')).toBe(true);
  });

  it('surfaces malformed cached provider results', async () => {
    const registry = new ProviderRegistry();
    registry.register(new CountingProvider());
    const store = new MemoryGraphStore();
    store.entries.set('counting:counting', {
      key: keyFor('counting'),
      value: { nodes: undefined, edges: [] } as unknown as ProviderResult,
    });

    await expect(orchestrateWithProviderResultStore(
      registry,
      config,
      { readme: null },
      store,
      async providerId => keyFor(providerId),
    ))
      .rejects.toThrow('Invalid cached graph store entry');
  });
});
