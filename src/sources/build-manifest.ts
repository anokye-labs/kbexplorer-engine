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
import {
  collectWithheldPaths,
  isWithheldPath,
  normalizeRepoPath,
  omitWithheldContentModel,
} from '../withheld';
import type { RepoData, RepoPullRequest, RepoSource } from './repo-data';
import type { RepoManifest } from './repo-manifest';
import type { PathMapping } from '../path-mapping';
import { planPathMapping } from '../path-mapping';
import { isLabelWithheld } from '../access';
import { isMarkdownDocument, readDocumentAccessLabel } from '../parser';

/** Options for fields `RepoData` cannot uniformly supply (see module docs). */
export interface BuildManifestOptions {
  /** Physical → logical mappings to forward to the source for mapped repository data. */
  pathMappings?: PathMapping[];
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
   * everyone who can load the site may read every file, or for an unpublished
   * manifest used to validate or analyze the complete repository.
   * Markdown whose access cannot be read is omitted even with this option.
   */
  includeWithheld?: boolean;
}

/**
 * Remove withheld documents, and every listing of their paths, from the bundle.
 * Names that other files mention, such as a link or a nodemap title, stay.
 */
function omitWithheldDocuments(data: RepoData, pathMappings: PathMapping[] = []): RepoData {
  const mapping = planPathMapping(pathMappings, data.pathMappingTree ?? data.tree);
  const withheld = collectWithheldPaths(data, mapping
    ? { toLogical: mapping.toLogical, toPhysical: mapping.toPhysical }
    : {});
  for (const [path, raw] of Object.entries(data.structuralFiles)) {
    if (!isMarkdownDocument(path) && !isMarkdownDocument(mapping?.toLogical(path) ?? path) &&
        isLabelWithheld(readDocumentAccessLabel(path, raw))) {
      withheld.add(normalizeRepoPath(path));
      if (mapping) {
        withheld.add(normalizeRepoPath(mapping.toLogical(path)));
      }
    }
  }
  if (withheld.size === 0) return data;

  // Count only. Documents with an unrecognized label are named by
  // readDocumentAccessLabel, because their authors have something to fix.
  console.warn(
    `[kbexplorer] Left ${withheld.size} access-restricted file${withheld.size === 1 ? '' : 's'} out of the manifest.`,
  );
  const keepFiles = (files: Record<string, string>) =>
    Object.fromEntries(Object.entries(files).filter(([path]) => !isWithheldPath(path, withheld)));
  const keepItems = <T extends { path: string }>(items: T[]) =>
    items.filter(({ path }) => !isWithheldPath(path, withheld));

  return {
    ...data,
    authoredContent: keepFiles(data.authoredContent),
    structuralFiles: keepFiles(data.structuralFiles),
    tree: keepItems(data.tree),
    readme: withheld.has('README.md') ? null : data.readme,
    ...(data.themeFilePath && isWithheldPath(data.themeFilePath, withheld) ? { themeFileRaw: null } : {}),
    ...(data.nodemapFiles ? { nodemapFiles: keepFiles(data.nodemapFiles) } : {}),
    ...(data.nodemapDirs
      ? {
          nodemapDirs: Object.fromEntries(
            Object.entries(data.nodemapDirs).map(([dir, items]) => [dir, keepItems(items)]),
          ),
        }
      : {}),
    contentModel: omitWithheldContentModel(data.contentModel, withheld),
  };
}

/** Unreadable nodemap Markdown is never serialized, even with opt-in inclusion. */
function omitUnavailableNodemapPaths(data: RepoData): RepoData {
  const unavailable = new Set((data.unavailableNodemapPaths ?? []).map(normalizeRepoPath));
  if (unavailable.size === 0) return data;
  const keepFiles = (files: Record<string, string>) =>
    Object.fromEntries(Object.entries(files).filter(([path]) => !isWithheldPath(path, unavailable)));
  const keepItems = <T extends { path: string }>(items: T[]) =>
    items.filter(({ path }) => !isWithheldPath(path, unavailable));
  return {
    ...data,
    authoredContent: keepFiles(data.authoredContent),
    structuralFiles: keepFiles(data.structuralFiles),
    tree: keepItems(data.tree),
    readme: isWithheldPath('README.md', unavailable) ? null : data.readme,
    ...(data.themeFilePath && isWithheldPath(data.themeFilePath, unavailable) ? { themeFileRaw: null } : {}),
    ...(data.withheldPaths ? { withheldPaths: data.withheldPaths.filter(path => !isWithheldPath(path, unavailable)) } : {}),
    ...(data.nodemapFiles ? { nodemapFiles: keepFiles(data.nodemapFiles) } : {}),
    ...(data.nodemapDirs
      ? {
          nodemapDirs: Object.fromEntries(
            Object.entries(data.nodemapDirs).map(([dir, items]) => [dir, keepItems(items)]),
          ),
        }
      : {}),
    contentModel: omitWithheldContentModel(data.contentModel, unavailable),
  };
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
  const sourceData = options.pathMappings
    ? await source.getRepoData({ pathMappings: options.pathMappings })
    : await source.getRepoData();
  const data = options.includeWithheld
    ? omitUnavailableNodemapPaths(sourceData)
    : omitWithheldDocuments(sourceData, options.pathMappings);

  const manifest: RepoManifest = {
    configRaw: options.configRaw ?? null,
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
  if (data.nodemapFiles !== undefined) manifest.nodemapFiles = data.nodemapFiles;
  if (data.nodemapDirs !== undefined) manifest.nodemapDirs = data.nodemapDirs;
  if (data.structuredNodeMapRaw !== null) manifest.structuredNodeMapRaw = data.structuredNodeMapRaw;
  if (Object.keys(data.structuralFiles).length > 0) manifest.structuralFiles = data.structuralFiles;
  if (data.contentModel) manifest.contentModel = data.contentModel;
  if (data.themeFileRaw) manifest.themeFileRaw = data.themeFileRaw;
  if (options.includeWithheld && data.withheldPaths?.length) manifest.withheldPaths = data.withheldPaths;

  if (options.augmentFrom) {
    const live = options.pathMappings
      ? await options.augmentFrom.getRepoData({ pathMappings: options.pathMappings })
      : await options.augmentFrom.getRepoData();
    manifest.issues = live.issues;
    manifest.pullRequests = live.pullRequests.map(toManifestPullRequest);
    manifest.commits = live.commits;
    if (live.repoMetadata !== null) manifest.repoMetadata = live.repoMetadata;
    if (live.branches.length > 0) manifest.branches = live.branches;
    if (live.releases.length > 0) manifest.releases = live.releases;
  }

  return manifest;
}
