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
import type { AccessConfig, KBConfig } from '@anokye-labs/kbexplorer-core';
import yaml from 'yaml';
import { readAccessLabel } from './access';
import { globToRegex } from './glob';
import { planPathMapping, type PathMapping } from './path-mapping';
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

/** A site config whose `access` section may also hold access rules. */
export type SiteConfig = Omit<KBConfig, 'access'> & { access?: AccessConfig & Partial<SiteAccessPolicy> };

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
/** An `access` key in YAML that doesn't parse, however it is indented or nested. */
const ACCESS_KEY = /(?:^|[\s{,])["']?access["']?\s*:/;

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

function readPattern(value: unknown, where: string): string {
  const relative = typeof value === 'string' ? value.trim().replace(/^(?:\.?\/)+/, '') : '';
  if (!relative) fail(where, 'must be a file pattern.');
  // Such a pattern would match nothing, and the rule would silently do nothing.
  if (/^!|[\\{}]|(?:^|\/)\.{1,2}(?:\/|$)|\/\//.test(relative)) {
    fail(where, 'can use only *, ** and ? as wildcards, and must be a plain path from the repository root.');
  }
  return relative.endsWith('/') ? `${relative}**` : relative;
}

function readRule(value: unknown, index: number): SiteAccessRule {
  const where = `rule ${index + 1}`;
  if (!isRecord(value)) fail(where, 'must be a mapping with "who" and "what" or "path".');
  checkKeys(value, RULE_KEYS, where);
  const rule: SiteAccessRule = { who: readAudience(value.who, `${where} "who"`) };
  if (value.what !== undefined) rule.what = readKinds(value.what, `${where} "what"`);
  if (value.path !== undefined) {
    const path = readPattern(value.path, `${where} "path"`);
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
  const rules = access.rules === undefined ? [] : access.rules;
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
    if (ACCESS_KEY.test(configRaw)) fail('config.yaml', 'can\'t be read as YAML.');
    return null;
  }
  if (isRecord(config)) return parseSiteAccess(config.access);
  if (ACCESS_KEY.test(configRaw)) fail('config.yaml', 'must be a mapping, not a list.');
  return null;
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
    if (rule.path !== undefined && (path === undefined || !globToRegex(rule.path, { wholeFolders: true }).test(path))) continue;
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

/** Whether a field that decides who may see a file has a value of the wrong type. */
function hasMalformedField(access: unknown): boolean {
  if (!isRecord(access)) return false;
  const isText = (value: unknown) => value === undefined || value === null || typeof value === 'string';
  const { classification, visibility, labels } = access;
  const isList = Array.isArray(labels) && labels.every(label => typeof label === 'string');
  return !isText(classification) || !isText(visibility) || !(labels === undefined || labels === null || isList);
}

/**
 * What a file's own access label says. A label that can't be read is reported as
 * such, including one in frontmatter that is broken or never closed. Any file can
 * be shown as Markdown, so the extension doesn't matter, except that a YAML file
 * can open with the same line without having frontmatter.
 */
export function readAccessLabelState(path: string, raw: string): 'none' | 'public' | 'labeled' | 'unreadable' {
  const text = `${raw.replace(/^\uFEFF/, '')}\n`;
  if (!/^---[ \t]*\r?\n/.test(text)) return 'none';
  const frontmatter = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/)?.[1];
  if (frontmatter === undefined) {
    return !/\.ya?ml$/i.test(path) && ACCESS_KEY.test(text) ? 'unreadable' : 'none';
  }
  let data: unknown;
  try {
    data = yaml.parse(frontmatter);
  } catch {
    // Handled below, like frontmatter that isn't a mapping.
  }
  if (!isRecord(data)) return ACCESS_KEY.test(frontmatter) ? 'unreadable' : 'none';
  const { access } = data;
  if (access === undefined || access === null || access === '') return 'none';
  const label = readAccessLabel(access);
  if (!label || hasMalformedField(access)) return 'unreadable';
  const isPublic = (value: string | undefined) => value === undefined || value.trim().toLowerCase() === 'public';
  return isPublic(label.classification) && isPublic(label.visibility) && !label.labels?.length
    ? 'public'
    : 'labeled';
}

type Snapshot = Omit<RepoData, 'repo' | 'listFiles'>;

export interface SiteAccessOptions {
  /** Repository path of the file behind `themeFileRaw`. Without it, that text is left out. */
  themeFile?: string | undefined;
  /** The mappings the graph is loaded with. The rules and the results use physical paths. */
  pathMappings?: PathMapping[] | undefined;
}

/** The files a map can name. With path mappings it can use either spelling. */
interface MapFiles {
  knownPaths: string[];
  isVisible(path: string): boolean;
  toLogical(path: string): string;
  toPhysical(path: string): string;
}

export interface SiteAccessResult<T> {
  data: T;
  /** Paths of docs and files that were left out. */
  omittedPaths: Set<string>;
  /** Documents left out because of their own access label, whatever the rules say. */
  labeledPaths: string[];
  /** Kinds of GitHub data that were left out and were not already empty. */
  omittedKinds: SiteContentKind[];
}

/** One spelling per file: `./a//b/../c` is `a/c`. Null when it leaves the repository. */
function canonicalPath(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.split(/[\\/]/)) {
    if (part === '..') {
      if (parts.pop() === undefined) return null;
    } else if (part && part !== '.') {
      parts.push(part);
    }
  }
  return parts.join('/');
}

function parentFolders(paths: string[]): Set<string> {
  const folders = new Set<string>();
  for (const path of paths) {
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      folders.add(path.slice(0, end));
    }
  }
  return folders;
}

/** Drop nodemap entries that only point at files the reader can't see, or at none that are known. */
function filterNodemap(raw: string, files: MapFiles): string | null {
  let map: unknown;
  try {
    map = yaml.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(map) || !Array.isArray(map.nodes)) return null;
  const known = new Set(files.knownPaths.map(canonicalPath));
  const isShown = (name: string) => {
    const path = files.toPhysical(name);
    return known.has(canonicalPath(path)) && files.isVisible(path);
  };
  const someVisible = (matches: (path: string) => boolean) =>
    files.knownPaths.some(path => matches(path) && files.isVisible(path));
  const matcher = (glob: string) => {
    const pattern = globToRegex(glob);
    return (path: string) => pattern.test(path) || pattern.test(files.toLogical(path));
  };
  let changed = false;
  const keepEntry = (entry: unknown): unknown[] => {
    if (!isRecord(entry)) return [];
    if (typeof entry.file === 'string') return isShown(entry.file) ? [entry] : [];
    if (Array.isArray(entry.files)) {
      const shown = entry.files.filter((path): path is string => typeof path === 'string' && isShown(path));
      if (shown.length === entry.files.length) return shown.length > 0 ? [entry] : [];
      changed = true;
      return shown.length > 0 ? [{ ...entry, files: shown }] : [];
    }
    if (typeof entry.glob === 'string') {
      const isSelected = matcher(entry.glob);
      const exclude = (Array.isArray(entry.exclude) ? entry.exclude : [])
        .filter((item): item is string => typeof item === 'string')
        .map(item => ({ item, matches: matcher(item) }));
      if (!someVisible(path => isSelected(path) && !exclude.some(rule => rule.matches(path)))) return [];
      // An exclusion that matches nothing visible has no effect, and can name a hidden file.
      const kept = exclude.filter(rule => someVisible(rule.matches));
      if (kept.length === exclude.length) return [entry];
      changed = true;
      return [{ ...entry, exclude: kept.map(rule => rule.item) }];
    }
    if (typeof entry.directory === 'string') {
      const folder = canonicalPath(files.toPhysical(entry.directory));
      return someVisible(path => folder === '' || path.startsWith(`${folder}/`)) ? [entry] : [];
    }
    return [];
  };
  const nodes = map.nodes.flatMap(keepEntry);
  // Untouched text keeps its comments and layout. Otherwise only the entries stay:
  // another key can hold a dropped one, such as a YAML anchor.
  return !changed && nodes.length === map.nodes.length ? raw : yaml.stringify({ nodes });
}

/** Whether a structured map has a glob that selects only hidden files, or can't be read. */
function hasHiddenGlob(raw: string, files: MapFiles): boolean {
  let map: unknown;
  try {
    map = yaml.parse(raw);
  } catch {
    return true;
  }
  const rules = isRecord(map) && Array.isArray(map.rules) ? map.rules : [];
  return rules.flatMap(rule => (isRecord(rule) ? rule.glob : [])).some(glob => {
    if (typeof glob !== 'string') return false;
    const pattern = globToRegex(glob);
    const selected = files.knownPaths.filter(path => pattern.test(path) || pattern.test(files.toLogical(path)));
    return selected.length > 0 && !selected.some(path => files.isVisible(path));
  });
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
  options: SiteAccessOptions = {},
): SiteAccessResult<T> {
  const modelPrefix = data.contentModel ? `${data.contentModel.root}/` : '';
  const modelFiles = data.contentModel?.files ?? {};
  const texts: Record<string, string> = {
    ...(options.themeFile && data.themeFileRaw ? { [options.themeFile]: data.themeFileRaw } : {}),
    ...data.structuralFiles,
    ...Object.fromEntries(Object.entries(modelFiles).map(([path, raw]) => [modelPrefix + path, raw])),
    ...data.nodemapFiles,
    ...data.authoredContent,
    ...(data.readme !== null ? { 'README.md': data.readme } : {}),
  };
  const docs = new Set([
    ...Object.keys(data.authoredContent),
    ...Object.keys(data.nodemapFiles ?? {}).filter(path => /\.(?:md|mdx|markdown)$/i.test(path)),
    'README.md',
  ].map(canonicalPath));
  const filePaths = (items: GHTreeItem[]) => items.filter(item => item.type !== 'tree').map(item => item.path);
  const inventory = new Set(filePaths([...data.tree, ...(data.pathMappingTree ?? [])]));
  // Folder listings use the spelling in the nodemap, which can differ from the inventory's.
  const listed = [...inventory, ...filePaths(Object.values(data.nodemapDirs ?? {}).flat())];
  const listedPaths = new Set(listed);
  /** The names a map's text can come from: those that are listed, or else all of them. */
  const mapFiles = (names: string[]) => {
    const present = names.filter(name => listedPaths.has(name));
    return present.length > 0 ? present : names;
  };
  const nodemapNames = mapFiles(['nodemap.yaml', 'nodemap.yml']);
  const structuredMapNames = mapFiles(['structured-node-map.yaml', 'structured-node-map.yml']);
  const mapTexts = [
    ...nodemapNames.map(name => [name, data.nodemapRaw ?? ''] as const),
    ...structuredMapNames.map(name => [name, data.structuredNodeMapRaw ?? ''] as const),
  ];
  const labeled = new Set(
    [...Object.entries(texts), ...mapTexts]
      .filter(([path, raw]) => {
        const label = readAccessLabelState(path, raw);
        return label === 'labeled' || label === 'unreadable';
      })
      .map(([path]) => canonicalPath(path) ?? path),
  );

  const spellings = new Map<string, string[]>();
  for (const path of listedPaths) {
    const key = path.toLowerCase();
    spellings.set(key, [...(spellings.get(key) ?? []), path]);
  }
  const isPathVisible = (path: string) =>
    !labeled.has(path) && canSee(resolveSiteAudience(policy, docs.has(path) ? 'docs' : 'files', path), reader);
  const isVisible = (path: string): boolean => {
    const file = canonicalPath(path);
    if (file === null || !isPathVisible(file)) return false;
    // Some file systems ignore case, so another spelling can open a listed file.
    return inventory.has(file) || (spellings.get(file.toLowerCase()) ?? []).every(isPathVisible);
  };
  const canSeeKind = (kind: SiteContentKind) => canSee(resolveSiteAudience(policy, kind), reader);

  const knownPaths = [...new Set([...listed, ...Object.keys(texts)])];
  const visiblePaths = knownPaths.filter(isVisible);
  const visible = new Set(visiblePaths);
  const omittedPaths = new Set(knownPaths.filter(path => !visible.has(path)));
  // A folder with nothing left to show would give away its name.
  const visibleFolders = parentFolders(visiblePaths.map(path => canonicalPath(path) ?? path));
  const keepItems = (items: GHTreeItem[]) =>
    items.filter(({ type, path }) => (type === 'tree' ? visibleFolders.has(path) : isVisible(path)));

  const omittedKinds: SiteContentKind[] = [];
  const keepList = <I>(kind: SiteContentKind, items: I[]): I[] => {
    if (items.length === 0 || canSeeKind(kind)) return items;
    omittedKinds.push(kind);
    return [];
  };
  const keepRepository = data.repoMetadata === null || canSeeKind('repository');
  if (!keepRepository) omittedKinds.push('repository');

  // The map describes structural files and can name any other. It goes when a
  // structural file does, fetched or not, or when its text names something hidden
  // or a glob selects only hidden files.
  const mapping = planPathMapping(options.pathMappings, data.pathMappingTree ?? data.tree);
  const mapNames: MapFiles = {
    knownPaths,
    isVisible,
    toLogical: mapping?.toLogical ?? (path => path),
    toPhysical: mapping?.toPhysical ?? (path => path),
  };
  const structuredMapText = (data.structuredNodeMapRaw ?? '').toLowerCase();
  const hiddenNames = [
    ...omittedPaths,
    ...[...parentFolders([...omittedPaths])].filter(folder => !visibleFolders.has(folder)).map(folder => `${folder}/`),
  ];
  const mapNamesHidden = [...omittedPaths].some(path => /(?:^|\/)(?:\.github\/|CODEOWNERS$)/.test(path))
    || hiddenNames.some(name =>
      [name, mapNames.toLogical(name)].some(spelling => structuredMapText.includes(spelling.toLowerCase())))
    || hasHiddenGlob(data.structuredNodeMapRaw ?? '', mapNames);
  const structuredNodeMapRaw =
    !mapNamesHidden && structuredMapNames.every(isVisible)
      ? data.structuredNodeMapRaw
      : null;
  const nodemapRaw = data.nodemapRaw !== null && nodemapNames.every(isVisible)
    ? filterNodemap(data.nodemapRaw, mapNames)
    : null;
  // Any other text can be a copy of either map, which would ship it unfiltered.
  const keepText = (raw: string): string | null =>
    raw === data.nodemapRaw ? nodemapRaw : raw === data.structuredNodeMapRaw ? structuredNodeMapRaw : raw;
  const keepFiles = (files: Record<string, string>, prefix = '') =>
    Object.fromEntries(Object.entries(files).flatMap(([path, raw]) => {
      const text = isVisible(prefix + path) ? keepText(raw) : null;
      return text === null ? [] : [[path, text]];
    }));
  const keptModelFiles = keepFiles(modelFiles, modelPrefix);

  return {
    data: {
      ...data,
      tree: keepItems(data.tree),
      ...(data.pathMappingTree ? { pathMappingTree: keepItems(data.pathMappingTree) } : {}),
      authoredContent: keepFiles(data.authoredContent),
      ...(data.contentOrigins
        ? { contentOrigins: Object.fromEntries(Object.entries(data.contentOrigins).filter(([path]) => isVisible(path))) }
        : {}),
      readme: data.readme !== null && isVisible('README.md') ? keepText(data.readme) : null,
      structuralFiles: keepFiles(data.structuralFiles),
      structuredNodeMapRaw,
      contentModel: data.contentModel && Object.keys(keptModelFiles).length > 0
        ? { ...data.contentModel, files: keptModelFiles }
        : null,
      nodemapRaw,
      ...(data.nodemapFiles ? { nodemapFiles: keepFiles(data.nodemapFiles) } : {}),
      ...(data.nodemapDirs
        ? {
            nodemapDirs: Object.fromEntries(
              Object.entries(data.nodemapDirs)
                .map(([dir, items]) => [dir, keepItems(items)] as const)
                .filter(([, items]) => items.length > 0),
            ),
          }
        : {}),
      ...(data.themeFileRaw
        ? { themeFileRaw: options.themeFile && isVisible(options.themeFile) ? keepText(data.themeFileRaw) : null }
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
