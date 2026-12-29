/**
 * GitHubApiSource (Phase 4 / F4 #321, #322; moved in
 * anokye-labs/kbexplorer-template#472, slice 4/5).
 *
 * A composite {@link RepoSource} over the live GitHub API. It is deliberately a
 * *composite* of two resource families that are never conflated:
 *
 *  • **Git** resources — `file` / `tree` / `commit` / `staging-area`, with the
 *    git-worktree affordances `read` / `write` / `stage`. Addressed `git://`.
 *  • **GitHub** resources — `issue` / `pull-request` / `release`, with their own
 *    operations (`comment` / `close` / `merge`). Addressed `github://`.
 *
 * Affordances are **per-retrieval**: the same file comes back `['read']` from a
 * plain read, `['read','write','stage']` when retrieved against a writable
 * worktree, and — once staged — additionally carries a first-class
 * `{ rel: 'staging-area', href }` link to the retrievable staging area. PR
 * draft/proposed/merge states are GitHub concepts and never appear as git
 * `stage` sub-states.
 *
 * The data path (`getRepoData`) reproduces the former remote loader's fetch
 * exactly, so the unified loader stays byte-identical for this source. The one
 * adaptation vs template is env-injection: the GitHub client's API base is now
 * supplied per call, so this source threads its optional {@link EngineEnv}
 * through every fetch it makes.
 */
import {
  STAGING_AREA_REL,
  type Affordance,
  type Resource,
  type ResourceQuery,
} from '@anokye-labs/kbexplorer-core';
import type { KBConfig, SourceConfig } from '@anokye-labs/kbexplorer-core';
import {
  fetchIssues,
  fetchIssuesAndPullRequests,
  fetchTree,
  fetchRecursiveTree,
  fetchFile,
  fetchFiles,
  fetchCommits,
  fetchReleases,
  fetchBranches,
  fetchRepoMetadata,
  type CacheStore,
  type GHBranchInfo,
} from '../github-client';
import type { GHIssue, GHTreeItem, GHCommit, GHRelease } from '../github-types';
import { isMarkdownDocument, loadConfig } from '../parser';
import type { ContentModelSource } from '../content-model';
import { hasExplicitStructuredContentPath, resolveStructuredContentPath } from '../structured-content';
import { createCachedReader, inspectListedMarkdown, warnUnreadableMarkdown } from './inspect-markdown';
import { collectNodemapData } from '../nodemap';
import { globToRegex } from '../glob';
import type { EngineEnv } from '../env';
import type { RepoData, RepoSource, RepoSourceOptions, RepoPullRequest, RepoMetadata } from './repo-data';
import { planPathMapping, toLogicalPath } from '../path-mapping';
import { normalizeRepoPath } from '../withheld';

export type ResolutionPreset = 'summary' | 'standard' | 'full';

interface FetchedData {
  issues: GHIssue[];
  pullRequests: GHIssue[];
  tree: GHTreeItem[];
  readme: string | null;
  commits: GHCommit[];
  releases: GHRelease[];
  branches: GHBranchInfo[];
  repoMetadata: RepoMetadata | null;
  authoredContent: Record<string, string>;
  structuralFiles: Record<string, string>;
  structuredNodeMapRaw: string | null;
  contentModel: ContentModelSource | null;
  config: KBConfig;
  themeFileRaw: string | null;
  nodemapRaw: string | null;
  nodemapFiles: Record<string, string>;
  nodemapDirs: Record<string, GHTreeItem[]>;
  unavailableNodemapPaths: string[];
  /** Listed Markdown found to be withheld, or unreadable, by {@link inspectListedMarkdown}. */
  withheldPaths?: string[];
  unreadableListedPaths?: string[];
}

type RepoFiles = Pick<
  FetchedData,
  | 'tree' | 'authoredContent' | 'structuralFiles' | 'structuredNodeMapRaw'
  | 'contentModel' | 'nodemapFiles' | 'nodemapDirs' | 'unavailableNodemapPaths'
  | 'withheldPaths' | 'unreadableListedPaths'
>;

/** Whether a repo path is a `.github` structural artifact or a CODEOWNERS file. */
function isStructuralPath(path: string, mappings?: RepoSourceOptions['pathMappings']): boolean {
  const isStructural = (candidate: string) =>
    candidate.startsWith('.github/') || /(^|\/)CODEOWNERS$/.test(candidate);
  return isStructural(path) || (!!mappings?.length && isStructural(toLogicalPath(path, mappings)));
}

/** Skip oversized `.github` blobs (mirrors the local manifest cap). */
const MAX_STRUCTURAL_FILE_SIZE = 256 * 1024;

/**
 * Fetch `structured-node-map.yaml`, falling back to `structured-node-map.yml`.
 * Mirrors `readStructuredNodeMap()` in `scripts/generate-manifest.js`, which
 * accepts both extensions for local manifest generation — remote mode must
 * not silently drop a repo's structured node map just because it uses `.yml`.
 * `tree`, when complete, rules out names without a request.
 */
async function fetchStructuredNodeMap(
  source: SourceConfig,
  tree: GHTreeItem[] | null,
  env?: EngineEnv,
  cache?: CacheStore,
): Promise<string | null> {
  for (const name of ['structured-node-map.yaml', 'structured-node-map.yml']) {
    if (tree && !tree.some(item => item.path === name)) continue;
    try {
      return await fetchFile(source, name, env, cache);
    } catch {
      // Try the next extension.
    }
  }
  return null;
}

/**
 * Fetch `nodemap.yaml`, falling back to `nodemap.yml`. Mirrors the old
 * generator's `readNodemap` (anokye-labs/kbexplorer-engine#23).
 */
async function fetchNodemapRaw(source: SourceConfig, env?: EngineEnv, cache?: CacheStore): Promise<string | null> {
  for (const name of ['nodemap.yaml', 'nodemap.yml']) {
    try {
      return await fetchFile(source, name, env, cache);
    } catch {
      // Try the next extension.
    }
  }
  return null;
}

export class GitHubApiSource implements RepoSource {
  readonly id = 'github-api';
  readonly name = 'GitHub API';
  /** Advisory universe; authoritative affordances live on each retrieval. */
  readonly possibleAffordances: Affordance[] = ['read', 'write', 'stage', 'comment', 'close', 'merge'];

  private fetchPromise: Promise<FetchedData> | null = null;

  private readonly source: SourceConfig;
  private readonly preset: ResolutionPreset;
  private readonly env?: EngineEnv | undefined;
  private readonly cache?: CacheStore | undefined;

  constructor(source: SourceConfig, preset: ResolutionPreset = 'standard', env?: EngineEnv, cache?: CacheStore) {
    this.source = source;
    this.preset = preset;
    this.env = env;
    this.cache = cache;
  }

  /** The locator of this repo's staging area (git index). */
  private get stagingHref(): string {
    return `git://${this.source.repo}/.git/index`;
  }

  /** Fetch (memoized) so `resolveConfig` + `getRepoData` share one round-trip. */
  private fetch(): Promise<FetchedData> {
    if (!this.fetchPromise) this.fetchPromise = this.fetchGitHubData();
    return this.fetchPromise;
  }

  /** Resolve the config without re-fetching. */
  async resolveConfig(): Promise<KBConfig> {
    return (await this.fetch()).config;
  }

  async resolveThemeFileRaw(): Promise<string | null> {
    return (await this.fetch()).themeFileRaw;
  }

  async getRepoData(options?: RepoSourceOptions): Promise<RepoData> {
    const data = await this.fetch();
    const authoredContent = { ...data.authoredContent };
    const structuralFiles = { ...data.structuralFiles };
    const mappings = options?.pathMappings;
    const mapping = mappings?.length ? planPathMapping(mappings, data.tree) : undefined;
    let nodemapFiles = data.nodemapFiles;
    let nodemapDirs = data.nodemapDirs;
    let unavailableNodemapPaths = data.unavailableNodemapPaths ?? [];
    if (mappings?.length) {
      const configuredContentPath = data.config.source.path?.replace(/^\/+|\/+$/g, '');
      if (configuredContentPath) {
        const contentPrefix = `${configuredContentPath}/`;
        const authoredPaths = data.tree
          .filter(item =>
            item.type === 'blob' &&
            item.path.endsWith('.md') &&
            toLogicalPath(item.path, mappings).startsWith(contentPrefix) &&
            authoredContent[item.path] === undefined,
          )
          .map(item => item.path);
        const files = await fetchFiles(this.source, authoredPaths, this.env, this.cache);
        for (const [path, content] of files) authoredContent[path] = content;
      }

      if (data.nodemapRaw && mapping) {
        const listedMarkdown = new Set(
          data.tree
            .filter(item => item.type === 'blob' && isMarkdownDocument(item.path))
            .map(item => normalizeRepoPath(item.path)),
        );
        const withheld = new Set((data.withheldPaths ?? []).map(normalizeRepoPath));
        const unreadable = new Set((data.unreadableListedPaths ?? []).map(normalizeRepoPath));
        const collected = await collectNodemapData(
          data.nodemapRaw,
          data.tree,
          async path =>
            nodemapFiles[path] ??
            authoredContent[path] ??
            structuralFiles[path] ??
            await fetchFile(this.source, path, this.env, this.cache).catch(() => null),
          async dir => data.nodemapDirs[dir] ?? await this.listNodemapDirFromTree(data.tree, dir),
          mapping.toPhysical,
          mapping.toLogical,
          async path => {
            const canonicalPath = normalizeRepoPath(path);
            if (!listedMarkdown.has(canonicalPath)) return undefined;
            if (unreadable.has(canonicalPath)) return 'unavailable';
            return withheld.has(canonicalPath) ? 'withheld' : 'public';
          },
        );
        nodemapFiles = collected.nodemapFiles;
        nodemapDirs = collected.nodemapDirs;
        unavailableNodemapPaths = collected.unavailableNodemapPaths;
      }

      const structuralPaths = data.tree
        .filter(item =>
          item.type === 'blob' &&
          isStructuralPath(item.path, mappings) &&
          !(typeof item.size === 'number' && item.size > MAX_STRUCTURAL_FILE_SIZE) &&
          structuralFiles[item.path] === undefined,
        )
        .map(item => item.path);
      if (structuralPaths.length > 0) {
        try {
          const files = await fetchFiles(this.source, structuralPaths, this.env, this.cache);
          for (const [path, content] of files) {
            if (content.length <= MAX_STRUCTURAL_FILE_SIZE) structuralFiles[path] = content;
          }
        } catch {
          // A relocated structural file can be absent or inaccessible.
        }
      }
    }
    return {
      repo: this.source.repo,
      tree: data.tree,
      authoredContent,
      nodemapRaw: data.nodemapRaw,
      // `nodemapFiles`/`nodemapDirs` are omitted (rather than assigned empty
      // objects) when there's nothing to report — this package enables
      // exactOptionalPropertyTypes, and the loader/manifest convention is to
      // leave optional fields unset rather than emit noisy `{}`.
      ...(Object.keys(nodemapFiles).length > 0 ? { nodemapFiles } : {}),
      ...(Object.keys(nodemapDirs).length > 0 ? { nodemapDirs } : {}),
      ...(unavailableNodemapPaths.length > 0 || data.unreadableListedPaths?.length
        ? { unavailableNodemapPaths: [...new Set([...unavailableNodemapPaths, ...data.unreadableListedPaths ?? []])] }
        : {}),
      listFiles: mappings?.length
        ? async pattern => {
          const matches = globToRegex(pattern);
          return data.tree.filter(item => item.type === 'blob' && matches.test(item.path)).map(item => item.path);
        }
        : async () => [],
      issues: data.issues,
      // Reproduce the former remote shaping: no head_branch (so WorkProvider
      // emits no branch connections), user/assignees retained for people.
      // (user/assignees are set conditionally because this package's config
      // enables exactOptionalPropertyTypes — an explicit `undefined` value is
      // not assignable to the optional target fields.)
      pullRequests: data.pullRequests.map(pr => {
        const mapped: RepoPullRequest = {
          number: pr.number,
          title: pr.title,
          body: pr.body ?? '',
          state: pr.state,
          labels: pr.labels.map(l => ({ name: l.name, color: l.color ?? '' })),
          html_url: pr.html_url,
          created_at: pr.created_at,
          updated_at: pr.updated_at,
        };
        if (pr.user) mapped.user = pr.user;
        if (pr.assignees) mapped.assignees = pr.assignees;
        return mapped;
      }),
      commits: data.commits,
      branches: data.branches,
      repoMetadata: data.repoMetadata,
      releases: data.releases,
      structuralFiles,
      structuredNodeMapRaw: data.structuredNodeMapRaw,
      contentModel: data.contentModel ?? null,
      readme: data.readme,
      themeFileRaw: data.themeFileRaw,
      ...(data.config.theme?.themesFile ? { themeFilePath: data.config.theme.themesFile } : {}),
      ...(data.withheldPaths?.length ? { withheldPaths: data.withheldPaths } : {}),
    };
  }

  // ── Formal resource surface (Git ≠ GitHub, per-retrieval affordances) ─────

  async retrieve(query: ResourceQuery): Promise<Resource[]> {
    const data = await this.fetch();
    const kind = query.kind;
    const worktree = query.worktree === true;
    const staged = query.staged === true;
    const out: Resource[] = [];

    if (kind === 'staging-area') {
      out.push(this.stagingAreaResource());
      return out;
    }

    // ── Git family ──
    if (!kind || kind === 'file' || kind === 'tree') {
      for (const item of data.tree) {
        if (kind === 'file' && item.type !== 'blob') continue;
        if (kind === 'tree' && item.type !== 'tree') continue;
        out.push(this.gitFileResource(item, { worktree, staged }));
      }
    }
    if (!kind || kind === 'commit') {
      for (const c of data.commits) out.push(this.commitResource(c));
    }

    // ── GitHub family ──
    if (!kind || kind === 'issue') {
      for (const issue of data.issues) out.push(this.issueResource(issue));
    }
    if (!kind || kind === 'pull-request') {
      for (const pr of data.pullRequests) out.push(this.pullRequestResource(pr));
    }
    if (!kind || kind === 'release') {
      for (const r of data.releases) out.push(this.releaseResource(r));
    }
    return out;
  }

  async get(href: string): Promise<Resource | undefined> {
    if (href === this.stagingHref) return this.stagingAreaResource();
    const all = await this.retrieve({});
    return all.find(r => r.href === href);
  }

  /**
   * A git file/tree resource. Affordances are situational:
   *  - plain read → `['read']`
   *  - writable worktree → `['read','write','stage']`
   *  - staged → `['read','write','stage']` PLUS a `staging-area` link.
   */
  private gitFileResource(
    item: { path: string; type: 'blob' | 'tree' },
    ctx: { worktree: boolean; staged: boolean },
  ): Resource {
    const href = `git://${this.source.repo}/${item.path}`;
    const affordances: Affordance[] = ctx.worktree || ctx.staged ? ['read', 'write', 'stage'] : ['read'];
    const links = [{ rel: 'self', href }];
    if (ctx.staged) {
      // A staged resource MUST link to its retrievable staging area.
      links.push({ rel: STAGING_AREA_REL, href: this.stagingHref });
    }
    return { href, kind: item.type === 'tree' ? 'tree' : 'file', affordances, links, body: { path: item.path } };
  }

  private stagingAreaResource(): Resource {
    return {
      href: this.stagingHref,
      kind: 'staging-area',
      affordances: ['read', 'stage'],
      links: [{ rel: 'self', href: this.stagingHref }],
      body: { repo: this.source.repo },
    };
  }

  private commitResource(c: GHCommit): Resource {
    const href = `git://${this.source.repo}/commit/${c.sha}`;
    return {
      href,
      kind: 'commit',
      affordances: ['read'],
      links: [{ rel: 'self', href }],
      body: { sha: c.sha, message: c.commit.message },
    };
  }

  private issueResource(issue: GHIssue): Resource {
    const href = `github://${this.source.repo}/issues/${issue.number}`;
    return {
      href,
      kind: 'issue',
      affordances: ['read', 'comment', 'close'],
      links: [{ rel: 'self', href }],
      body: { number: issue.number, title: issue.title, state: issue.state },
    };
  }

  private pullRequestResource(pr: GHIssue): Resource {
    const href = `github://${this.source.repo}/pull/${pr.number}`;
    return {
      href,
      kind: 'pull-request',
      affordances: ['read', 'comment', 'close', 'merge'],
      links: [{ rel: 'self', href }],
      body: { number: pr.number, title: pr.title, state: pr.state },
    };
  }

  private releaseResource(r: GHRelease): Resource {
    const href = `github://${this.source.repo}/releases/${r.tag_name}`;
    return {
      href,
      kind: 'release',
      affordances: ['read'],
      links: [{ rel: 'self', href }],
      body: { tag: r.tag_name },
    };
  }

  // ── Data path (moved verbatim from the former remote loader) ──────────────

  private async fetchGitHubData(): Promise<FetchedData> {
    const source = this.source;
    const preset = this.preset;
    const env = this.env;
    const cache = this.cache;
    const configPromise = loadConfig(source, env, cache);

    const themeFilePromise = configPromise.then(config => config.theme?.themesFile
      ? fetchFile(source, config.theme.themesFile, env, cache).catch(() => null)
      : null);

    const nodemapRawPromise = fetchNodemapRaw(source, env, cache);
    const readmePromise = fetchFile(source, 'README.md', env, cache).catch(() => null);

    // The tree does not depend on the config, so request it right away.
    const treePromise = preset === 'summary'
      ? Promise.resolve(null)
      : fetchRecursiveTree(source, env, cache).catch(() => null);

    const listsPromise = preset === 'summary'
      ? fetchIssues(source, env, cache)
        .catch(() => [] as GHIssue[])
        .then(issues => ({ issues, pullRequests: [] as GHIssue[] }))
      : fetchIssuesAndPullRequests(source, env, cache);

    const [
      config, { issues, pullRequests }, readme, releases, themeFileRaw, branches, repoMetadata, nodemapRaw, commits, repoFiles,
    ] = await Promise.all([
      configPromise,
      listsPromise,
      readmePromise,
      fetchReleases(source, 30, env, cache).catch(() => [] as GHRelease[]),
      themeFilePromise,
      fetchBranches(source, env, cache).catch(() => [] as GHBranchInfo[]),
      fetchRepoMetadata(source, env, cache).catch(() => null),
      nodemapRawPromise,
      preset === 'full'
        ? fetchCommits(source, 50, env, cache).catch(() => [] as GHCommit[])
        : Promise.resolve<GHCommit[]>([]),
      configPromise.then(config => this.fetchRepoFiles(config, treePromise, nodemapRawPromise, readmePromise)),
    ]);

    return {
      issues, pullRequests, readme, commits, releases, branches, repoMetadata, config,
      themeFileRaw: themeFileRaw ?? null, nodemapRaw, ...repoFiles,
    };
  }

  /**
   * The tree and everything located through it. Runs alongside the list
   * endpoints; its own file groups stay sequential to bound request concurrency.
   */
  private async fetchRepoFiles(
    config: KBConfig,
    treePromise: Promise<{ items: GHTreeItem[]; complete: boolean } | null>,
    nodemapRawPromise: Promise<string | null>,
    readmePromise: Promise<string | null>,
  ): Promise<RepoFiles> {
    const source = this.source;
    const preset = this.preset;
    const env = this.env;
    const cache = this.cache;

    let tree: GHTreeItem[] = [];
    const authoredContent: Record<string, string> = {};
    const structuralFiles: Record<string, string> = {};
    let structuredNodeMapRaw: string | null = null;
    let contentModel: ContentModelSource | null = null;
    let nodemapFiles: Record<string, string> = {};
    let nodemapDirs: Record<string, GHTreeItem[]> = {};
    let unavailableNodemapPaths: string[] = [];
    let withheldPaths: string[] = [];
    let unreadableListedPaths: string[] = [];

    if (preset === 'standard' || preset === 'full') {
      const recursive = await treePromise;
      const fullTree = recursive?.items ?? null;
      tree = fullTree ?? [];
      // Every subtree is a slice of the same recursive response; only ask
      // GitHub again if that request failed.
      const subtree = async (root: string): Promise<GHTreeItem[]> =>
        fullTree
          ? fullTree.filter(item => item.path.startsWith(`${root}/`))
          : fetchTree(source, root, env, cache);

      if (config.source.path) {
        try {
          const contentTree = await subtree(config.source.path);
          const mdFiles = contentTree
            .filter(item => item.type === 'blob' && item.path.endsWith('.md'))
            .map(item => item.path);
          const files = await fetchFiles(source, mdFiles, env, cache);
          for (const [path, content] of files) {
            authoredContent[path] = content;
          }
        } catch {
          // Content directory may not exist
        }
      }

      contentModel = await this.fetchContentModel(config, subtree);

      try {
        const structuralPaths = tree
          .filter(item =>
            item.type === 'blob' &&
            isStructuralPath(item.path) &&
            !(typeof item.size === 'number' && item.size > MAX_STRUCTURAL_FILE_SIZE),
          )
          .map(item => item.path);
        if (structuralPaths.length > 0) {
          const files = await fetchFiles(source, structuralPaths, env, cache);
          for (const [path, content] of files) {
            if (content.length > MAX_STRUCTURAL_FILE_SIZE) continue;
            structuralFiles[path] = content;
          }
        }
        structuredNodeMapRaw = await fetchStructuredNodeMap(source, recursive?.complete ? tree : null, env, cache);
      } catch {
        // `.github` may not exist — safe no-op.
      }

      const nodemapRaw = await nodemapRawPromise;
      const readme = await readmePromise;
      const sizes = new Map(tree.map(item => [normalizeRepoPath(item.path), item.size ?? 0]));
      const readCached = createCachedReader(
        path => fetchFile(source, path, env, cache).catch(() => null),
        authoredContent,
        structuralFiles,
        Object.fromEntries(
          Object.entries(contentModel?.files ?? {}).map(([path, raw]) => [`${contentModel!.root}/${path}`, raw]),
        ),
        readme === null ? {} : { 'README.md': readme },
      );
      const readForAccess = async (path: string): Promise<string | null> => {
        const content = await readCached(path);
        // The contents API returns no content for large files, which hides their label.
        return content === '' && (sizes.get(normalizeRepoPath(path)) ?? 0) > 0 ? null : content;
      };
      if (nodemapRaw !== null) {
        try {
          const collected = await collectNodemapData(
            nodemapRaw,
            tree,
            readForAccess,
            dir => this.listNodemapDirFromTree(tree, dir),
          );
          nodemapFiles = collected.nodemapFiles;
          nodemapDirs = collected.nodemapDirs;
          unavailableNodemapPaths = collected.unavailableNodemapPaths;
        } catch {
          // Malformed nodemap.yaml — safe no-op.
        }
      }

      readCached.setCachingEnabled(false);
      const inspected = await inspectListedMarkdown(tree, readForAccess);
      withheldPaths = inspected.withheldPaths;
      unreadableListedPaths = inspected.unavailablePaths;
      warnUnreadableMarkdown([...new Set([...unavailableNodemapPaths, ...unreadableListedPaths])]);
    }

    return {
      tree,
      authoredContent,
      structuralFiles,
      structuredNodeMapRaw,
      contentModel,
      nodemapFiles,
      nodemapDirs,
      unavailableNodemapPaths,
      withheldPaths,
      unreadableListedPaths,
    };
  }

  /**
   * Direct children of `dir` in an already-fetched git tree — a nodemap
   * `directory:` entry's listing derived with no extra API call. Skips
   * dotfile-named children, mirroring the local source's `listNodemapDir`.
   */
  private listNodemapDirFromTree(tree: GHTreeItem[], dir: string): Promise<GHTreeItem[]> {
    const normalized = dir.replace(/\/+$/, '');
    const prefix = normalized ? `${normalized}/` : '';
    const out = tree.filter(item => {
      if (!item.path.startsWith(prefix)) return false;
      const rest = item.path.slice(prefix.length);
      if (rest === '' || rest.includes('/')) return false;
      return !rest.startsWith('.');
    });
    return Promise.resolve(out);
  }

  private async fetchContentModel(
    config: KBConfig,
    subtree: (root: string) => Promise<GHTreeItem[]>,
  ): Promise<ContentModelSource | null> {
    const env = this.env;
    const cache = this.cache;
    const root = resolveStructuredContentPath(config, env);
    const explicitPath = hasExplicitStructuredContentPath(config, env);
    try {
      const contentModelTree = await subtree(root);
      const paths = contentModelTree
        .filter(item => item.type === 'blob')
        .map(item => item.path)
        .filter(path => !path.slice(root.length + 1).split('/').some(segment => segment.startsWith('.')));
      if (paths.length === 0) {
        if (explicitPath) {
          console.warn(`[github-api-source] No structured content files found at configured path ${root}`);
        }
        return null;
      }

      const files = await fetchFiles(this.source, paths, env, cache);
      const sourceFiles: Record<string, string> = {};
      for (const [path, content] of files) {
        const relativePath = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
        sourceFiles[relativePath] = content;
      }

      if (Object.keys(sourceFiles).length === 0) {
        if (explicitPath) {
          console.warn(`[github-api-source] Structured content path ${root} was listed but no files could be fetched`);
        }
        return null;
      }

      const listedYamlPaths = paths
        .map(path => path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path)
        .filter(path => /\.ya?ml$/i.test(path) && sourceFiles[path] === undefined);
      return {
        root,
        files: sourceFiles,
        ...(listedYamlPaths.length > 0 ? { listedYamlPaths: [...new Set(listedYamlPaths)] } : {}),
      };
    } catch (error) {
      console.warn(`[github-api-source] Failed to fetch structured content from ${root}:`, error);
      return null;
    }
  }
}
