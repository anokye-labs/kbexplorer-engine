/**
 * Provider orchestrator — runs registered providers in dependency order
 * and merges their results into a unified KBGraph.
 */
import type { KBNode, KBGraph, KBConfig } from '@anokye-labs/kbexplorer-core';
import type { ProviderRegistry } from './providers';
import { extractClusters } from './parser';
import { buildGraph } from './graph';
import { filterAccessWithheld, isAccessWithheld } from './access';
import {
  applyTransforms,
  DEFAULT_TRANSFORMS,
  type GraphTransform,
  type TransformContext,
} from './transforms';

/**
 * Run all registered providers in dependency order and collect their nodes.
 * Lower-level helper for callers that need to apply transforms before
 * building the final graph.
 */
export async function collectProviderNodes(
  registry: ProviderRegistry,
  config: KBConfig,
): Promise<KBNode[]> {
  const providers = registry.getExecutionOrder();
  const allNodes: KBNode[] = [];

  for (const provider of providers) {
    const result = await provider.resolve(config, filterAccessWithheld(allNodes));
    allNodes.push(...result.nodes);
  }

  return allNodes;
}

/**
 * Run all registered providers in dependency order and merge their
 * results into a unified KBGraph.
 */
export async function orchestrate(
  registry: ProviderRegistry,
  config: KBConfig,
): Promise<KBGraph> {
  const allNodes = await collectProviderNodes(registry, config);
  const visibleNodes = filterAccessWithheld(allNodes);
  const clusters = extractClusters(visibleNodes, config);
  return buildGraph(allNodes, clusters, config.identity);
}

/**
 * Run providers, then the ordered post-provider transform stage, then build the
 * final graph. This is the single assembly path shared by the local and remote
 * loaders: they wire providers + a {@link TransformContext} and call this; all
 * post-processing (README synthesis, issue→directory linking, issue splitting)
 * lives in the transforms, not the loaders.
 */
export async function orchestrateWithTransforms(
  registry: ProviderRegistry,
  config: KBConfig,
  ctx: TransformContext,
  transforms: readonly GraphTransform[] = DEFAULT_TRANSFORMS,
): Promise<KBGraph> {
  const allNodes = await collectProviderNodes(registry, config);
  const withheldNodes = allNodes.filter(isAccessWithheld);
  // Filter first: a transform may copy a node's text into nodes without its label.
  const transformed = applyTransforms(filterAccessWithheld(allNodes), ctx, transforms);
  const visibleNodes = filterAccessWithheld(transformed);
  const clusters = extractClusters(visibleNodes, config);
  return buildGraph([...transformed, ...withheldNodes], clusters, config.identity);
}
