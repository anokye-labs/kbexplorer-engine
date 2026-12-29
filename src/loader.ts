/**
 * Unified knowledge-base loader (Phase 4 / F4 #318).
 *
 * Collapses the former local + remote loaders into a single entrypoint:
 * `loadKnowledgeBase(source, config)`. The {@link RepoSource} abstracts *where*
 * the data comes from (a manifest, the GitHub API, a future custom SoR); this
 * function wires the providers from the source's {@link RepoData} bundle and
 * runs the shared transform stage. Provider wiring is conditional on what the
 * bundle actually carries, so each source produces byte-identical output to its
 * former dedicated loader.
 */
import type { KBGraph, KBConfig } from '@anokye-labs/kbexplorer-core';
import { ProviderRegistry } from './providers';
import { FilesProvider } from './providers/files-provider';
import { AuthoredProvider } from './providers/authored-provider';
import { AuthoredRichMarkdownProvider } from './providers/authored-rich-markdown-provider';
import { WorkProvider } from './providers/work-provider';
import { PersonProvider } from './providers/person-provider';
import { StructuralProvider } from './providers/structural-provider';
import { ContentModelProvider } from './providers/content-model-provider';
import { orchestrateWithTransforms } from './orchestrator';
import type { RepoSource, RepoData } from './sources/repo-data';
import { resolveGraphStoreOptions } from './store/config';
import type { EngineEnv } from './env';
import { buildProviderResultCacheKey } from './store/fingerprint';
import type { SqliteByteStore } from './store/sqlite-runtime';
import type { FileTreeOptions } from './parser';
import { planPathMapping, type PathMapping } from './path-mapping';
import { globToRegex } from './glob';
import { DEFAULT_TRANSFORMS } from './transforms';
import { WithheldOwnershipProvider } from './providers/withheld-ownership-provider';
import { collectWithheldPaths, isWithheldPath, omitWithheldContentModel } from './withheld';

/** Build + register the provider pipeline from a normalized {@link RepoData} bundle. */
export function registerProviders(
  registry: ProviderRegistry,
  data: RepoData,
  options: RegisterProvidersOptions = {},
): void {
  registerProvidersWithWithheldPaths(registry, data, options, collectWithheldPaths(data));
}

type RegisterProvidersOptions = {
  fileTree?: FileTreeOptions;
  toLogicalPath?: (path: string) => string;
  toPhysicalPath?: (path: string) => string;
};

function registerProvidersWithWithheldPaths(
  registry: ProviderRegistry,
  data: RepoData,
  options: RegisterProvidersOptions,
  withheld: ReadonlySet<string>,
): void {
  const authoredContent = Object.fromEntries(
    Object.entries(data.authoredContent).filter(([path]) => !isWithheldPath(path, withheld)),
  );
  if (data.tree.length > 0) {
    const fileTree = data.tree.filter(item =>
      !isWithheldPath(options.toPhysicalPath?.(item.path) ?? item.path, withheld));
    registry.register(new FilesProvider(
      fileTree, data.repo, undefined, options.fileTree, options.toPhysicalPath,
    ));
  }

  if (Object.keys(authoredContent).length > 0 || data.nodemapRaw) {
    const inventory = data.pathMappingTree ?? data.tree;
    const toLogicalPath = options.toLogicalPath;
    const sourceListFiles = data.listFiles;
    // Sources list physical paths; a nodemap glob may also use the logical spelling.
    const listFiles = toLogicalPath && sourceListFiles
      ? async (pattern: string) => {
        const regex = globToRegex(pattern);
        const listed = new Set(await sourceListFiles(pattern));
        const matched = inventory
          .filter(item => item.type === 'blob' &&
            (listed.has(item.path) || regex.test(toLogicalPath(item.path))))
          .map(item => item.path);
        return [...new Set([...matched, ...listed])];
      }
      : sourceListFiles;
    registry.register(new AuthoredProvider(
      authoredContent,
      data.nodemapRaw,
      data.nodemapFiles,
      data.nodemapDirs,
      listFiles,
      toLogicalPath,
      options.toPhysicalPath,
      toLogicalPath
        ? new Set(inventory
          .filter(item => item.type === 'blob')
          .map(item => toLogicalPath(item.path)))
        : undefined,
      withheld,
    ));
  }

  // Authored docs opting into rich-Markdown (`display: rich-markdown`) are
  // ingested into rich-md nodes (data.richMarkdown.blocks) by the published
  // provider's pure `./lib`; AuthoredProvider skips these (no double-emit).
  if (Object.keys(authoredContent).length > 0) {
    registry.register(new AuthoredRichMarkdownProvider(authoredContent, options.toLogicalPath));
  }

  const withheldContent = Object.fromEntries(
    Object.entries(data.authoredContent).filter(([path]) => isWithheldPath(path, withheld)),
  );
  if (Object.keys(withheldContent).length > 0) {
    registry.register(new WithheldOwnershipProvider(withheldContent, options.toLogicalPath));
  }

  const workPRs = data.pullRequests.map(pr => ({
    number: pr.number,
    title: pr.title,
    body: pr.body,
    state: pr.state,
    labels: pr.labels,
    html_url: pr.html_url,
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    ...(pr.head_branch !== undefined ? { head_branch: pr.head_branch } : {}),
    ...(pr.user !== undefined ? { user: pr.user } : {}),
  }));
  registry.register(new WorkProvider(
    data.issues,
    workPRs,
    data.commits,
    data.branches,
    data.repoMetadata,
    data.releases,
  ));

  registry.register(new PersonProvider(
    data.issues,
    data.pullRequests.map(pr => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      html_url: pr.html_url,
      ...(pr.user !== undefined ? { user: pr.user } : {}),
      ...(pr.assignees !== undefined ? { assignees: pr.assignees } : {}),
    })),
  ));

  // Structural nodes carry no access label either, so drop withheld documents here.
  const structuralFiles = Object.fromEntries(
    Object.entries(data.structuralFiles).filter(([path]) => !isWithheldPath(path, withheld)),
  );
  if (Object.keys(structuralFiles).length > 0) {
    registry.register(new StructuralProvider(
      structuralFiles, data.structuredNodeMapRaw, undefined, options.toLogicalPath,
    ));
  }

  registry.register(new ContentModelProvider(omitWithheldContentModel(data.contentModel, withheld)));
}

/**
 * Load a knowledge base from any {@link RepoSource}. Single replacement for the
 * former `loadLocalKnowledgeBase` / `loadRemoteKnowledgeBase` bodies.
 *
 * Two call shapes are supported (distinguished by the first argument):
 *
 *  1. **Positional / advanced** — `loadKnowledgeBase(source, config, env?, options?)`
 *     returns `{ graph, config }`. This is the form the kbexplorer-template
 *     pins by SHA and MUST remain byte-for-byte compatible.
 *
 *  2. **Config-first / scripting** — `loadKnowledgeBase(config, options?)`
 *     returns the bare {@link KBGraph}. The source is taken from
 *     `options.source` when provided, otherwise a default
 *     {@link GitHubApiSource} is constructed from `config.source`. This is the
 *     ergonomic entry for scripts that "just want the graph".
 *
 * The overload is resolved purely by argument shape: a {@link RepoSource} is an
 * object exposing a `getRepoData()` method, whereas a {@link KBConfig} is not.
 */
export interface LoadKnowledgeBaseOptions {
  /** Optional file-tree grouping; omitted preserves the legacy two-level depth. */
  fileTree?: FileTreeOptions;
  /**
   * Physical → logical path prefixes, so a relocated project keeps its graph
   * ids and references. Source paths stay physical. See {@link PathMapping}.
   */
  pathMappings?: PathMapping[];
  /**
   * The source to load from. When omitted, a {@link GitHubApiSource} is built
   * from `config.source`. Supply a {@link ManifestSource}, `FileSystemSource`,
   * or any custom {@link RepoSource} to load from elsewhere.
   */
  source?: RepoSource;
  /** Optional engine environment (e.g. GitHub API base) threaded to sources/store. */
  env?: EngineEnv;
  importBaseUrl?: string | URL;
  graphStore?: {
    byteStore?: SqliteByteStore;
    locateFile?: (file: string) => string;
  };
}

type PositionalOptions = {
  fileTree?: FileTreeOptions;
  pathMappings?: PathMapping[];
  importBaseUrl?: string | URL;
  graphStore?: {
    byteStore?: SqliteByteStore;
    locateFile?: (file: string) => string;
  };
};

// Advanced/positional form — unchanged public contract.
export function loadKnowledgeBase(
  source: RepoSource,
  config: KBConfig,
  env?: EngineEnv,
  options?: PositionalOptions,
): Promise<{ graph: KBGraph; config: KBConfig }>;
// Config-first scripting form — returns the bare graph.
export function loadKnowledgeBase(
  config: KBConfig,
  options?: LoadKnowledgeBaseOptions,
): Promise<KBGraph>;
export async function loadKnowledgeBase(
  arg1: RepoSource | KBConfig,
  arg2?: KBConfig | LoadKnowledgeBaseOptions,
  arg3?: EngineEnv,
  arg4?: PositionalOptions,
): Promise<{ graph: KBGraph; config: KBConfig } | KBGraph> {
  if (isRepoSource(arg1)) {
    return loadFromSource(arg1, arg2 as KBConfig, arg3, arg4);
  }

  // Config-first: arg1 is the config, arg2 is the scripting options bag.
  const config = arg1;
  const options = (arg2 as LoadKnowledgeBaseOptions | undefined) ?? {};
  const source = options.source ?? (await defaultSourceFor(config, options.env));

  const positionalOptions: PositionalOptions = {};
  if (options.fileTree !== undefined) positionalOptions.fileTree = options.fileTree;
  if (options.pathMappings !== undefined) positionalOptions.pathMappings = options.pathMappings;
  if (options.importBaseUrl !== undefined) positionalOptions.importBaseUrl = options.importBaseUrl;
  if (options.graphStore !== undefined) positionalOptions.graphStore = options.graphStore;

  const { graph } = await loadFromSource(source, config, options.env, positionalOptions);
  return graph;
}

/** Structural test for the positional form: a {@link RepoSource} carries `getRepoData`. */
function isRepoSource(value: RepoSource | KBConfig): value is RepoSource {
  return typeof (value as Partial<RepoSource>).getRepoData === 'function';
}

/**
 * Build the default {@link RepoSource} for the config-first form: a live
 * {@link GitHubApiSource} over `config.source`. Imported lazily so scripts that
 * always pass their own `options.source` never pull the GitHub client path in.
 */
async function defaultSourceFor(config: KBConfig, env?: EngineEnv): Promise<RepoSource> {
  const { GitHubApiSource } = await import('./sources/github-api-source');
  return new GitHubApiSource(config.source, undefined, env);
}

/**
 * Core loader body (shared by both call shapes). Wires providers from the
 * source's {@link RepoData} bundle, runs external providers declared in config,
 * and executes the shared transform/store stage.
 */
async function loadFromSource(
  source: RepoSource,
  config: KBConfig,
  env?: EngineEnv,
  options?: PositionalOptions,
): Promise<{ graph: KBGraph; config: KBConfig }> {
  if (options?.pathMappings) planPathMapping(options.pathMappings, []);
  const data = await source.getRepoData(
    options?.pathMappings ? { pathMappings: options.pathMappings } : undefined,
  );

  const mapping = planPathMapping(options?.pathMappings, data.pathMappingTree ?? data.tree);
  const transforms = mapping ? [...DEFAULT_TRANSFORMS, mapping.transform] : DEFAULT_TRANSFORMS;
  const withheldPaths = collectWithheldPaths(data);
  const transformContext = {
    readme: isWithheldPath('README.md', withheldPaths) ? null : data.readme,
    ...(mapping ? { toPhysicalPath: mapping.toPhysical } : {}),
  };

  const registry = new ProviderRegistry();
  registerProvidersWithWithheldPaths(
    registry,
    mapping
      ? {
          ...data,
          tree: data.tree.map(item => ({ ...item, path: mapping.toLogical(item.path) })),
          // Keep the physical inventory for sources that only supply `tree`.
          pathMappingTree: data.pathMappingTree ?? data.tree,
        }
      : data,
    {
      ...(options?.fileTree ? { fileTree: options.fileTree } : {}),
      ...(mapping ? { toLogicalPath: mapping.toLogical } : {}),
      ...(mapping ? { toPhysicalPath: mapping.toPhysical } : {}),
    },
    withheldPaths,
  );

  // External providers declared in config (local-ES-module first; F5).
  if (config.providers && config.providers.length > 0) {
    const { loadExternalProviders } = await import('./plugin-loader');
    const externals = await loadExternalProviders(
      config.providers,
      options?.importBaseUrl !== undefined ? { importBaseUrl: options.importBaseUrl } : undefined,
    );
    for (const p of externals) registry.register(p);
  }

  const storeOptions = resolveGraphStoreOptions(env);
  if (storeOptions.mode === 'sqlite') {
    const [
      { SQLiteGraphStore },
      { orchestrateWithProviderResultStore },
    ] = await Promise.all([
      import('./store/sqlite-graph-store'),
      import('./store/store-orchestrator'),
    ]);
    const store = await SQLiteGraphStore.create(options?.graphStore?.byteStore, options?.graphStore?.locateFile);
    const graph = await orchestrateWithProviderResultStore(
      registry,
      config,
      transformContext,
      store,
      (providerId, previousContentHash) =>
        buildProviderResultCacheKey(
          source, config, data, providerId, previousContentHash, options?.fileTree, options?.pathMappings,
          withheldPaths,
        ),
      transforms,
    );
    return { graph, config };
  }

  const graph = await orchestrateWithTransforms(registry, config, transformContext, transforms);
  return { graph, config };
}
