/**
 * Site access rules: which parts of a repository a KBX site may show
 * (anokye-labs/kbexplorer#168).
 *
 * GitHub's own access is the default. A site owner can open content up or hold
 * it back with `access.default` and `access.rules` in `config.yaml`. This module
 * reads those rules and applies them to a repository snapshot, so the built
 * site, the graph and search all follow from one decision.
 *
 * A rule only decides what KBX shows. It can't hide anything that GitHub itself
 * shows to the same reader.
 */
import yaml from 'yaml';
import { globToRegex } from './glob';
import { readAccessLabelState } from './parser';
import type { GHTreeItem } from './github-types';
import type { RepoData } from './sources/repo-data';

export const SITE_CONTENT_KINDS = [
  'docs',
  'files',
  'issues',
  'pull-requests',
  'commits',
  'branches',
  'releases',
  'repository',
] as const;
export type SiteContentKind = (typeof SITE_CONTENT_KINDS)[number];

/** Who may see something: anyone, whoever GitHub lets in, people who can write, or no one. */
export const SITE_AUDIENCES = ['everyone', 'github', 'collaborators', 'nobody'] as const;
export type SiteAudience = (typeof SITE_AUDIENCES)[number];

export interface SiteAccessRule {
  /** Kinds the rule covers. Without it, a `path` rule covers docs and files. */
  what?: SiteContentKind[];
  /** Glob over repository paths, such as `content/internal/**`. */
  path?: string;
  who: SiteAudience;
}

export interface SiteAccessPolicy {
  default: SiteAudience;
  /** The last matching rule wins, as in CODEOWNERS. */
  rules: SiteAccessRule[];
}

/** The reader a snapshot is prepared for. */
export interface SiteReader {
  /** The reader can open the repository on GitHub. Leave false when that isn't known. */
  canReadOnGitHub: boolean;
  /** The reader can write to the repository. */
  isCollaborator?: boolean;
}

const ACCESS_KEYS = new Set(['default', 'rules', 'redactionBoundary', 'commitRedactionStubs']);
const RULE_KEYS = new Set(['what', 'path', 'who']);
const PATH_KINDS: readonly SiteContentKind[] = ['docs', 'files'];

function fail(where: string, problem: string): never {
  throw new Error(`Site access rules: ${where} ${problem}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkKeys(value: Record<string, unknown>, allowed: Set<string>, where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(where, `has an unknown key "${key}". Use ${[...allowed].join(', ')}.`);
  }
}

function readAudience(value: unknown, where: string): SiteAudience {
  const audience = SITE_AUDIENCES.find(candidate => candidate === value);
  return audience ?? fail(where, `must be one of ${SITE_AUDIENCES.join(', ')}.`);
}

function readKinds(value: unknown, where: string): SiteContentKind[] {
  const values: unknown[] = Array.isArray(value) ? value : [value];
  if (values.length === 0) fail(where, 'must name at least one kind of content.');
  return values.map(item =>
    SITE_CONTENT_KINDS.find(kind => kind === item)
      ?? fail(where, `must use only ${SITE_CONTENT_KINDS.join(', ')}.`));
}

function normalizePattern(pattern: string): string {
  const relative = pattern.trim().replace(/^(?:\.?\/)+/, '');
  return relative.endsWith('/') ? `${relative}**` : relative;
}

function readRule(value: unknown, index: number): SiteAccessRule {
  const where = `rule ${index + 1}`;
  if (!isRecord(value)) fail(where, 'must be a mapping with "who" and "what" or "path".');
  checkKeys(value, RULE_KEYS, where);
  const rule: SiteAccessRule = { who: readAudience(value.who, `${where} "who"`) };
  if (value.what !== undefined) rule.what = readKinds(value.what, `${where} "what"`);
  if (value.path !== undefined) {
    const path = typeof value.path === 'string' ? normalizePattern(value.path) : '';
    if (!path) fail(`${where} "path"`, 'must be a file pattern.');
    if (rule.what?.some(kind => !PATH_KINDS.includes(kind))) {
      fail(where, 'can combine "path" only with docs and files.');
    }
    rule.path = path;
  }
  if (!rule.what && !rule.path) fail(where, 'needs "what" or "path".');
  return rule;
}

/**
 * Read the rules from a parsed config's `access` value. Returns `null` when the
 * site sets neither `default` nor `rules`, which leaves every build as it was.
 * Throws on anything it can't read: a rule that is silently skipped could
 * publish what it was meant to hold back.
 */
export function parseSiteAccess(access: unknown): SiteAccessPolicy | null {
  if (access === undefined || access === null) return null;
  if (!isRecord(access)) fail('"access"', 'must be a mapping.');
  checkKeys(access, ACCESS_KEYS, '"access"');
  if (!('default' in access) && !('rules' in access)) return null;
  const rules = access.rules ?? [];
  if (!Array.isArray(rules)) fail('"rules"', 'must be a list.');
  return {
    default: access.default === undefined ? 'github' : readAudience(access.default, '"default"'),
    rules: rules.map(readRule),
  };
}

/** Read the rules from raw `config.yaml` text. */
export function parseSiteAccessFromConfig(configRaw: string | null | undefined): SiteAccessPolicy | null {
  if (!configRaw) return null;
  let config: unknown;
  try {
    config = yaml.parse(configRaw);
  } catch {
    // Other settings fall back to defaults on broken YAML. Access rules must not.
    if (/^\s*["']?access["']?\s*:/m.test(configRaw)) fail('config.yaml', 'can\'t be read as YAML.');
    return null;
  }
  return isRecord(config) ? parseSiteAccess(config.access) : null;
}

/** Remove the `access` section, which names what a site holds back. */
export function omitSiteAccess(configRaw: string): string {
  const parsed = yaml.parseDocument(configRaw);
  parsed.delete('access');
  return parsed.toString();
}

/** Who may see one item. `path` is the repository path of a doc or file. */
export function resolveSiteAudience(
  policy: SiteAccessPolicy,
  kind: SiteContentKind,
  path?: string,
): SiteAudience {
  let audience = policy.default;
  for (const rule of policy.rules) {
    if (rule.what ? !rule.what.includes(kind) : !PATH_KINDS.includes(kind)) continue;
    if (rule.path !== undefined && (path === undefined || !globToRegex(rule.path).test(path))) continue;
    audience = rule.who;
  }
  return audience;
}

export function canSee(audience: SiteAudience, reader: SiteReader): boolean {
  switch (audience) {
    case 'everyone': return true;
    case 'github': return reader.canReadOnGitHub;
    case 'collaborators': return reader.isCollaborator === true;
    case 'nobody': return false;
  }
}

type Snapshot = Omit<RepoData, 'repo' | 'listFiles' | 'pathMappingTree' | 'themeFileRaw'>;

export interface SiteAccessResult<T> {
  data: T;
  /** Paths of docs and files that were left out. */
  omittedPaths: Set<string>;
  /** Documents left out because of their own access label, whatever the rules say. */
  labeledPaths: string[];
  /** Kinds of GitHub data that were left out and were not already empty. */
  omittedKinds: SiteContentKind[];
}

function filterTree(items: GHTreeItem[], isVisible: (path: string) => boolean): GHTreeItem[] {
  const files = items.filter(item => item.type !== 'tree' && isVisible(item.path));
  const folders = new Set<string>();
  for (const { path } of files) {
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      folders.add(path.slice(0, end));
    }
  }
  const kept = new Set(files);
  // A folder with nothing left to show would give away its name.
  return items.filter(item => (item.type === 'tree' ? folders.has(item.path) : kept.has(item)));
}

/** Drop nodemap entries that only point at files the reader can't see. */
function filterNodemap(raw: string, knownPaths: string[], isVisible: (path: string) => boolean): string | null {
  let map: unknown;
  try {
    map = yaml.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(map) || !Array.isArray(map.nodes)) return null;
  const someVisible = (matches: (path: string) => boolean) => {
    const matched = knownPaths.filter(matches);
    return matched.length === 0 ? false : matched.some(isVisible);
  };
  const nodes = map.nodes.flatMap((entry: unknown) => {
    if (!isRecord(entry)) return [];
    if (typeof entry.file === 'string') return isVisible(entry.file) ? [entry] : [];
    if (Array.isArray(entry.files)) {
      const files = entry.files.filter((path): path is string => typeof path === 'string' && isVisible(path));
      return files.length > 0 ? [{ ...entry, files }] : [];
    }
    if (typeof entry.glob === 'string') {
      const pattern = globToRegex(entry.glob);
      return someVisible(path => pattern.test(path)) ? [entry] : [];
    }
    if (typeof entry.directory === 'string') {
      const folder = entry.directory.replace(/\/+$/, '');
      return someVisible(path => folder === '' || folder === '.' || path.startsWith(`${folder}/`)) ? [entry] : [];
    }
    return [];
  });
  return yaml.stringify({ ...map, nodes });
}

/**
 * Keep only what `reader` may see. Everything that names a hidden file goes with
 * it: its text, tree entry, folder listing and nodemap entry. Text that other
 * documents write about it stays.
 */
export function applySiteAccess<T extends Snapshot>(
  data: T,
  policy: SiteAccessPolicy,
  reader: SiteReader,
): SiteAccessResult<T> {
  const texts: Record<string, string> = {
    ...data.structuralFiles,
    ...data.nodemapFiles,
    ...data.authoredContent,
    ...(data.readme !== null ? { 'README.md': data.readme } : {}),
  };
  const docs = new Set([
    ...Object.keys(data.authoredContent),
    ...Object.keys(data.nodemapFiles ?? {}).filter(path => /\.(?:md|mdx|markdown)$/i.test(path)),
    'README.md',
  ]);
  const labeled = new Set(
    Object.entries(texts)
      .filter(([path, raw]) => {
        const label = readAccessLabelState(path, raw);
        return label === 'labeled' || label === 'unreadable';
      })
      .map(([path]) => path),
  );
  const isVisible = (path: string) =>
    !labeled.has(path) && canSee(resolveSiteAudience(policy, docs.has(path) ? 'docs' : 'files', path), reader);
  const canSeeKind = (kind: SiteContentKind) => canSee(resolveSiteAudience(policy, kind), reader);

  const modelPrefix = data.contentModel ? `${data.contentModel.root}/` : '';
  const modelFiles = data.contentModel?.files ?? {};
  const knownPaths = [...new Set([
    ...data.tree.filter(item => item.type !== 'tree').map(item => item.path),
    ...Object.values(data.nodemapDirs ?? {}).flat().filter(item => item.type !== 'tree').map(item => item.path),
    ...Object.keys(texts),
    ...Object.keys(modelFiles).map(path => modelPrefix + path),
  ])];
  const omittedPaths = new Set(knownPaths.filter(path => !isVisible(path)));

  const omittedKinds: SiteContentKind[] = [];
  const keepList = <I>(kind: SiteContentKind, items: I[]): I[] => {
    if (items.length === 0 || canSeeKind(kind)) return items;
    omittedKinds.push(kind);
    return [];
  };
  const keepFiles = (files: Record<string, string>, prefix = '') =>
    Object.fromEntries(Object.entries(files).filter(([path]) => isVisible(prefix + path)));

  const structuralFiles = keepFiles(data.structuralFiles);
  const structuralComplete =
    Object.keys(structuralFiles).length === Object.keys(data.structuralFiles).length;
  const keptModelFiles = keepFiles(modelFiles, modelPrefix);
  const keepRepository = data.repoMetadata === null || canSeeKind('repository');
  if (!keepRepository) omittedKinds.push('repository');

  return {
    data: {
      ...data,
      tree: filterTree(data.tree, isVisible),
      authoredContent: keepFiles(data.authoredContent),
      readme: isVisible('README.md') ? data.readme : null,
      structuralFiles,
      // The map can name any structural file, so it goes when one of them does.
      structuredNodeMapRaw:
        structuralComplete && isVisible('structured-node-map.yaml') ? data.structuredNodeMapRaw : null,
      contentModel: data.contentModel && Object.keys(keptModelFiles).length > 0
        ? { ...data.contentModel, files: keptModelFiles }
        : null,
      nodemapRaw: data.nodemapRaw === null || omittedPaths.size === 0
        ? data.nodemapRaw
        : filterNodemap(data.nodemapRaw, knownPaths, isVisible),
      ...(data.nodemapFiles ? { nodemapFiles: keepFiles(data.nodemapFiles) } : {}),
      ...(data.nodemapDirs
        ? {
            nodemapDirs: Object.fromEntries(
              Object.entries(data.nodemapDirs)
                .map(([dir, items]) => [dir, filterTree(items, isVisible)] as const)
                .filter(([, items]) => items.length > 0),
            ),
          }
        : {}),
      issues: keepList('issues', data.issues),
      pullRequests: keepList('pull-requests', data.pullRequests),
      commits: keepList('commits', data.commits),
      branches: keepList('branches', data.branches),
      releases: keepList('releases', data.releases),
      repoMetadata: keepRepository ? data.repoMetadata : null,
    },
    omittedPaths,
    labeledPaths: [...labeled].sort(),
    omittedKinds,
  };
}
