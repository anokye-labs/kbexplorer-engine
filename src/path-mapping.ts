/**
 * Physical → logical repository path mapping, so a relocated project can keep
 * the graph identity it had before the move. Providers still read physical
 * files; only graph ids, identities and references use logical paths, while
 * `source.path` / `sourceFile.path` stay physical for reading and editing.
 */
import type { KBNode, Connection } from '@anokye-labs/kbexplorer-core';
import type { GHTreeItem } from './github-types';
import type { GraphTransform } from './transforms';

/** A repository-relative file or directory prefix and the path it is known by in the graph. */
export interface PathMapping {
  from: string;
  to: string;
}

type Translate = (path: string) => string;

const within = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

function assertMappings(mappings: PathMapping[]): void {
  const froms = new Set<string>();
  const tos = new Set<string>();
  for (const mapping of mappings) {
    for (const path of [mapping.from, mapping.to]) {
      if (path.includes('\\') || path.split('/').some(part => part === '' || part === '.' || part === '..')) {
        throw new RangeError(`pathMappings entries must be repository-relative paths: "${path}"`);
      }
    }
    if (froms.has(mapping.from) || tos.has(mapping.to)) {
      throw new RangeError(`pathMappings must not repeat "${mapping.from}" or "${mapping.to}"`);
    }
    froms.add(mapping.from);
    tos.add(mapping.to);
  }
  // A target overlapping any source would make translation depend on how often it runs.
  for (const from of froms) {
    for (const to of tos) {
      if (within(from, to) || within(to, from)) {
        throw new RangeError(`pathMappings source "${from}" overlaps target "${to}"`);
      }
    }
  }
}

function translator(pairs: Array<[string, string]>): Translate {
  const ordered = [...pairs].sort(([a], [b]) => b.length - a.length);
  return path => {
    const match = ordered.find(([prefix]) => within(path, prefix));
    return match ? `${match[1]}${path.slice(match[0].length)}` : path;
  };
}

/** Translate one physical repository path to the path the graph knows it by. */
export function toLogicalPath(path: string, mappings: PathMapping[]): string {
  return translator(mappings.map(m => [m.from, m.to]))(path);
}

/** Order the logical tree the way the physical source was ordered. */
function sortLike(original: GHTreeItem[], mapped: GHTreeItem[]): GHTreeItem[] {
  const codeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  // Git (and so the GitHub API) orders a directory as if its name ended in "/".
  const git = (a: GHTreeItem, b: GHTreeItem) =>
    codeUnit(a.type === 'tree' ? `${a.path}/` : a.path, b.type === 'tree' ? `${b.path}/` : b.path);
  const orders = [git, (a: GHTreeItem, b: GHTreeItem) => codeUnit(a.path, b.path)];
  const used = orders.find(order => original.every((item, i) => i === 0 || order(original[i - 1]!, item) <= 0));
  return mapped.sort(used ?? ((a, b) => a.path.localeCompare(b.path)));
}

function translateTarget(target: string, toLogical: Translate, fileTreeIds: Set<string>) {
  const prefix = /^(?:file|dir)-/.exec(target)?.[0] ?? '';
  if (!prefix) return { physical: target, logical: target, to: target, rewritten: false };
  const physical = target.slice(prefix.length);
  const logical = toLogical(physical);
  const to = `${prefix}${logical}`;
  const rewritten = logical !== physical && fileTreeIds.has(to);
  return { physical, logical, to: rewritten ? to : target, rewritten };
}

function canonicalConnections(
  connections: Connection[],
  toLogical: Translate,
  fileTreeIds: Set<string>,
): Connection[] {
  const seen = new Map<string, boolean>();
  const result: Connection[] = [];
  for (const connection of connections) {
    const { physical, logical, to, rewritten } = translateTarget(connection.to, toLogical, fileTreeIds);
    // Two spellings of one target collapse into one edge, as they did before the move.
    const key = `${to}\u0000${connection.type ?? 'references'}\u0000${connection.relation ?? ''}`;
    const earlier = seen.get(key);
    if (earlier !== undefined && (earlier || rewritten) && connection.source !== 'frontmatter') continue;
    seen.set(key, rewritten || earlier === true);
    result.push(rewritten
      ? {
          ...connection,
          to,
          description: connection.description === `References ${physical}`
            ? `References ${logical}`
            : connection.description,
        }
      : connection);
  }
  return result;
}

export interface PathMappingPlan {
  /** The file tree rewritten to logical paths. */
  tree: GHTreeItem[];
  toLogical: Translate;
  /** Resolve a logical file or directory path back to its physical repository path. */
  toPhysical: Translate;
  /** Final transform: logical references and identities, physical source paths. */
  transform: GraphTransform;
}

/** Validate `mappings` against `tree`; `undefined` when no mapping is requested. */
export function planPathMapping(
  mappings: PathMapping[] | undefined,
  tree: GHTreeItem[],
): PathMappingPlan | undefined {
  if (!mappings?.length) return undefined;
  assertMappings(mappings);
  const toLogical = translator(mappings.map(m => [m.from, m.to]));
  const reverse = translator(mappings.map(m => [m.to, m.from]));

  const physicalFiles = new Map<string, string>();
  const physicalFilePaths = new Set<string>();
  const physicalDirs = new Set<string>();
  const logicalDirs = new Set<string>();
  for (const item of tree) {
    const logical = toLogical(item.path);
    if (item.type === 'blob') {
      physicalFilePaths.add(item.path);
      const other = physicalFiles.get(logical);
      if (other !== undefined && other !== item.path) {
        throw new Error(`pathMappings collision: "${other}" and "${item.path}" both map to "${logical}"`);
      }
      physicalFiles.set(logical, item.path);
    }
    if (item.type === 'tree') {
      physicalDirs.add(item.path);
      logicalDirs.add(logical);
    }
    const parts = item.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      physicalDirs.add(parts.slice(0, i).join('/'));
      logicalDirs.add(toLogical(parts.slice(0, i).join('/')));
    }
    const logicalParts = logical.split('/');
    for (let i = 1; i < logicalParts.length; i++) {
      logicalDirs.add(logicalParts.slice(0, i).join('/'));
    }
  }
  for (const logical of physicalFiles.keys()) {
    if (logicalDirs.has(logical)) {
      throw new Error(`pathMappings collision: "${logical}" is both a file and a directory after mapping`);
    }
    const parts = logical.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (physicalFiles.has(dir)) {
        throw new Error(`pathMappings collision: "${dir}" is both a file and a directory after mapping`);
      }
    }
  }

  const physicalPath = (logical: string): string => {
    const file = physicalFiles.get(logical);
    if (file !== undefined) return file;
    const moved = reverse(logical);
    return physicalDirs.has(moved) ? moved : logical;
  };

  return {
    tree: sortLike(tree, tree.map(item => ({ ...item, path: toLogical(item.path) }))),
    toLogical,
    toPhysical: physicalPath,
    transform: {
      name: 'path-mapping',
      apply(nodes: KBNode[]) {
        const fileTreeIds = new Set(
          nodes.filter(node => node.provider === 'files').map(node => node.id),
        );
        for (const node of nodes) {
          node.connections = canonicalConnections(node.connections, toLogical, fileTreeIds);
          if (node.parent) node.parent = translateTarget(node.parent, toLogical, fileTreeIds).to;
          if (node.identity?.startsWith('urn:file:')) {
            const sourcePath = node.source.type === 'file'
              ? node.source.path
              : node.source.type === 'authored'
                ? node.source.file
                : undefined;
            if (sourcePath) {
              const logical = toLogical(sourcePath);
              if (
                logical !== sourcePath
                && node.identity === `urn:file:${sourcePath}`
                && (physicalFilePaths.has(sourcePath) || physicalDirs.has(sourcePath))
              ) {
                node.identity = `urn:file:${logical}`;
              }
            }
          }
          if (node.provider === 'files' && node.source.type === 'file') {
            node.source = { ...node.source, path: physicalPath(node.source.path) };
          }
        }
        return nodes;
      },
    },
  };
}
