/**
 * buildManifest() — the manifest PRODUCER (anokye-labs/kbexplorer-engine#17,
 * the anchor child of the thin-CLI/fat-engine epic
 * anokye-labs/kbexplorer-template#463).
 *
 * The engine already owned the manifest **consume** path — `ManifestSource`,
 * the `RepoSource` acquisition adapters (`GitHubApiSource`, `FileSystemSource`),
 * and the `RepoManifest` snapshot shape itself (`./repo-manifest`). What was
 * missing was the **producer**: something that turns a `RepoSource` into a
 * `RepoManifest`. That logic lived duplicated outside the engine, in
 * kbexplorer-template's `scripts/generate-manifest.js` and the CLI's
 * byte-parallel `src/lib/repo-manifest.ts` fork (flagged by cli#232).
 *
 * `buildManifest` closes that loop *without* re-implementing any fetching:
 * acquisition (GitHub REST calls, local filesystem walks) already lives on the
 * injected `RepoSource`. This function drives it through the existing
 * `getRepoData()` seam exactly once and re-shapes the normalized `RepoData`
 * bundle into the serializable `RepoManifest` snapshot — the mechanical,
 * source-agnostic half of what the template script does before it writes
 * `repo-manifest.json` to disk. It is deliberately the mirror image of
 * `ManifestSource.getRepoData()` (which maps `RepoManifest` → `RepoData`);
 * this maps `RepoData` → `RepoManifest`.
 *
 * Signature note (`buildManifest(source, options)`, not `(source, config)`):
 * every `RepoManifest` field this function assembles comes straight off
 * `RepoData` — none of them need a resolved `KBConfig`. The two fields a
 * `RepoSource` cannot uniformly supply are threaded in via `options` instead:
 *
 *  - `configRaw` — the raw (pre-YAML-parse) `config.yaml` text. `KBConfig`
 *    (what `GitHubApiSource.resolveConfig()` / a local `loadConfig()` caller
 *    would have) is already-parsed, so it can't round-trip back to source
 *    text. Callers already hold (or can cheaply obtain) the raw text — a local
 *    caller reads the same file `FileSystemSource` walks, and a remote caller
 *    already has the engine's exported `fetchFile` to hand — so this function
 *    accepts it rather than duplicating a second raw-fetch code path.
 *  - `generatedAt` — the snapshot timestamp. Defaults to
 *    `new Date().toISOString()` but is overridable so callers (and this
 *    package's own tests) can produce deterministic output for
 *    idempotency/`--check`-drift assertions, matching the issue's requirement
 *    that source-derived fields (everything *except* `generatedAt`/live
 *    GitHub state) be deterministic.
 *
 * `nodemapFiles`/`nodemapDirs` are passed through as-is from `RepoData` when a
 * source populates them (neither shipped `RepoSource` does yet — both leave
 * `nodemapRaw: null`, matching their existing, unchanged behavior — so
 * `buildManifest` carries whatever future sources supply without
 * re-implementing the template script's nodemap-collection logic itself,
 * which is out of this issue's scope: see the issue's "non-goals").
 */
import yaml from 'yaml';
import { isDocumentWithheld, omitWithheldFiles } from '../parser';
import {
  applySiteAccess,
  omitSiteAccess,
  parseSiteAccessFromConfig,
  resolveSiteAudience,
  SITE_CONTENT_KINDS,
  type SiteAccessPolicy,
} from '../site-access';
import type { RepoData, RepoPullRequest, RepoSource } from './repo-data';
import type { RepoManifest } from './repo-manifest';

/** Options for fields `RepoData` cannot uniformly supply (see module docs). */
export interface BuildManifestOptions {
  /** Raw (pre-parse) `config.yaml` text to embed, or `null`/omitted when there is none. */
  configRaw?: string | null;
  /**
   * Overrides the snapshot timestamp. Defaults to `new Date().toISOString()`.
   * Pass a fixed value for deterministic/idempotency tests and `--check` drift
   * comparisons, which must ignore this volatile field regardless.
   */
  generatedAt?: string;
  /** When set, overlay the live-GitHub fields from this source onto the primary-source manifest (hybrid: local content + live augmentation). */
  augmentFrom?: RepoSource;
  /**
   * Keep documents whose access label withholds them. Off by default: a manifest
   * is usually bundled into a site, where anyone who can load the page can read
   * all of it, including text the graph hides (#65). Turn it on only when
   * everyone who can load the site may read every file, or for a manifest that
   * is only validated: links to left-out documents look broken without them. It
   * also turns off the site's access rules.
   */
  includeWithheld?: boolean;
  /**
   * Whether anyone can open the repository on GitHub, for sites with access
   * rules. Defaults to what the repository metadata says. When neither is known
   * the repository counts as private, and only what a rule opens to `everyone`
   * is kept.
   */
  repositoryIsPublic?: boolean;
}

/**
 * Remove withheld documents, and every listing of their paths, from the bundle.
 * Names that other files mention, such as a link or a nodemap title, stay.
 */
function omitWithheldDocuments(data: RepoData): RepoData {
  const withheld = new Set<string>();
  const contentMaps = [data.authoredContent, data.nodemapFiles ?? {}, data.structuralFiles];
  if (data.readme !== null) contentMaps.push({ 'README.md': data.readme });
  for (const files of contentMaps) {
    for (const [path, raw] of Object.entries(files)) {
      if (!withheld.has(path) && isDocumentWithheld(path, raw)) withheld.add(path);
    }
  }
  const contentModel = data.contentModel && {
    ...data.contentModel,
    files: omitWithheldFiles(data.contentModel.files),
  };
  for (const path of Object.keys(data.contentModel?.files ?? {})) {
    if (!Object.hasOwn(contentModel!.files, path)) withheld.add(`${contentModel!.root}/${path}`);
  }
  if (withheld.size === 0) return data;

  console.warn(
    `[kbexplorer] Left ${withheld.size} access-restricted file${withheld.size === 1 ? '' : 's'} out of the manifest.`,
  );
  const keepFiles = <T>(files: Record<string, T>) =>
    Object.fromEntries(Object.entries(files).filter(([path]) => !withheld.has(path)));
  const keepItems = <T extends { path: string }>(items: T[]) => items.filter(({ path }) => !withheld.has(path));

  return {
    ...data,
    authoredContent: keepFiles(data.authoredContent),
    ...(data.contentOrigins ? { contentOrigins: keepFiles(data.contentOrigins) } : {}),
    structuralFiles: keepFiles(data.structuralFiles),
    contentModel,
    tree: keepItems(data.tree),
    readme: withheld.has('README.md') ? null : data.readme,
    ...(data.contentOrigins ? { contentOrigins: keepFiles(data.contentOrigins) } : {}),
    ...(data.nodemapFiles ? { nodemapFiles: keepFiles(data.nodemapFiles) } : {}),
    ...(data.nodemapDirs
      ? {
          nodemapDirs: Object.fromEntries(
            Object.entries(data.nodemapDirs).map(([dir, items]) => [dir, keepItems(items)]),
          ),
        }
      : {}),
  };
}

/** Keep only what the site's rules let everyone read, and report what that changed. */
function applyRulesForEveryone(
  data: RepoData,
  policy: SiteAccessPolicy,
  isPublic: boolean | undefined,
  themeFile: string | undefined,
): RepoData {
  const result = applySiteAccess(data, policy, { canReadOnGitHub: isPublic === true }, { themeFile });
  if (isPublic === undefined) {
    console.warn('[kbexplorer] Can\'t tell whether this repository is public, so only content open to everyone is kept.');
  }
  if (result.omittedPaths.size > 0 || result.omittedKinds.length > 0) {
    const files = result.omittedPaths.size;
    const parts = [...(files > 0 ? [`${files} file${files === 1 ? '' : 's'}`] : []), ...result.omittedKinds];
    console.warn(`[kbexplorer] Access rules left out: ${parts.join(', ')}.`);
  }
  for (const path of result.labeledPaths) {
    console.warn(`[kbexplorer] ${path}: left out because of its access label. Write a rule for it and remove the label.`);
  }
  if (isPublic !== true) {
    const opened = SITE_CONTENT_KINDS.filter(kind => resolveSiteAudience(policy, kind) === 'everyone');
    const files = Object.keys(result.data.authoredContent);
    console.warn(
      `[kbexplorer] Open to everyone although the repository isn't known to be public: ${
        [...opened, ...files].join(', ') || 'nothing'}.`,
    );
  }
  return result.data;
}

/** The repository path in `theme.themesFile`, when the config names one. */
function readThemeFilePath(configRaw: string | null | undefined): string | undefined {
  const config = yaml.parse(configRaw ?? '') as { theme?: { themesFile?: unknown } } | null;
  const path = config?.theme?.themesFile;
  return typeof path === 'string' ? path : undefined;
}

/** Drop the `RepoPullRequest`-only `user`/`assignees` fields the `RepoManifest` shape doesn't carry. */
function toManifestPullRequest(pr: RepoPullRequest): RepoManifest['pullRequests'][number] {
  const mapped: RepoManifest['pullRequests'][number] = {
    number: pr.number,
    title: pr.title,
    body: pr.body,
    state: pr.state,
    labels: pr.labels,
    html_url: pr.html_url,
    created_at: pr.created_at,
    updated_at: pr.updated_at,
  };
  if (pr.head_branch !== undefined) mapped.head_branch = pr.head_branch;
  return mapped;
}

/**
 * Drive `source.getRepoData()` once and assemble a `RepoManifest` snapshot
 * from the result — the producer half of the `ManifestSource` contract.
 */
export async function buildManifest(
  source: RepoSource,
  options: BuildManifestOptions = {},
): Promise<RepoManifest> {
  const policy = options.includeWithheld ? null : parseSiteAccessFromConfig(options.configRaw);
  const sourceData = await source.getRepoData();
  // With rules in force, documents with a label are left out along with the rest below.
  let data = options.includeWithheld || policy ? sourceData : omitWithheldDocuments(sourceData);

  if (options.augmentFrom) {
    const live = await options.augmentFrom.getRepoData();
    data = {
      ...data,
      issues: live.issues,
      pullRequests: live.pullRequests,
      commits: live.commits,
      repoMetadata: live.repoMetadata ?? data.repoMetadata,
      branches: live.branches.length > 0 ? live.branches : data.branches,
      releases: live.releases.length > 0 ? live.releases : data.releases,
    };
  }

  let configRaw = options.configRaw ?? null;
  if (policy && configRaw) {
    const shared = omitSiteAccess(configRaw);
    // Any other text can be a copy of the config, which would ship the rules.
    const withoutRules = (raw: string) => (raw === options.configRaw ? shared : raw);
    const filesWithoutRules = (files: Record<string, string>) =>
      Object.fromEntries(Object.entries(files).map(([path, raw]) => [path, withoutRules(raw)]));
    data = {
      ...data,
      authoredContent: filesWithoutRules(data.authoredContent),
      readme: data.readme && withoutRules(data.readme),
      nodemapRaw: data.nodemapRaw && withoutRules(data.nodemapRaw),
      structuredNodeMapRaw: data.structuredNodeMapRaw && withoutRules(data.structuredNodeMapRaw),
      structuralFiles: filesWithoutRules(data.structuralFiles),
      contentModel: data.contentModel && { ...data.contentModel, files: filesWithoutRules(data.contentModel.files) },
      ...(data.nodemapFiles ? { nodemapFiles: filesWithoutRules(data.nodemapFiles) } : {}),
      ...(data.themeFileRaw ? { themeFileRaw: withoutRules(data.themeFileRaw) } : {}),
    };
    configRaw = shared;
  }

  if (policy) {
    const isPrivate = data.repoMetadata?.private;
    const isPublic = options.repositoryIsPublic ?? (typeof isPrivate === 'boolean' ? !isPrivate : undefined);
    data = applyRulesForEveryone(data, policy, isPublic, readThemeFilePath(options.configRaw));
  }

  const manifest: RepoManifest = {
    configRaw,
    authoredContent: data.authoredContent,
    tree: data.tree,
    readme: data.readme,
    issues: data.issues,
    pullRequests: data.pullRequests.map(toManifestPullRequest),
    commits: data.commits,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
  };

  // Optional fields are set only when the source actually supplied something —
  // this package enables `exactOptionalPropertyTypes`, and it keeps a manifest
  // built from a source with nothing to report (e.g. no releases) free of
  // noisy empty-array/null noise, mirroring how `ManifestSource` treats them
  // as absent-safe on the way back in.
  if (data.branches.length > 0) manifest.branches = data.branches;
  if (data.releases.length > 0) manifest.releases = data.releases;
  if (data.repoMetadata) manifest.repoMetadata = data.repoMetadata;
  if (data.nodemapRaw !== null) manifest.nodemapRaw = data.nodemapRaw;
  if (data.contentOrigins !== undefined) manifest.contentOrigins = data.contentOrigins;
  if (data.nodemapFiles !== undefined) manifest.nodemapFiles = data.nodemapFiles;
  if (data.nodemapDirs !== undefined) manifest.nodemapDirs = data.nodemapDirs;
  if (data.structuredNodeMapRaw !== null) manifest.structuredNodeMapRaw = data.structuredNodeMapRaw;
  if (Object.keys(data.structuralFiles).length > 0) manifest.structuralFiles = data.structuralFiles;
  if (data.contentModel) manifest.contentModel = data.contentModel;
  if (data.themeFileRaw) manifest.themeFileRaw = data.themeFileRaw;

  return manifest;
}
