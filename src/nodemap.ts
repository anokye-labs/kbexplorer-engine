/**
 * nodemap.yaml parser — reads a nodemap definition and produces KBNode[].
 *
 * The nodemap defines how repository files, directories, and globs map
 * to knowledge-graph nodes.  This module is standalone: callers provide
 * I/O callbacks so it works with both GitHub API and local filesystem.
 */

import { renderSafeMarkdown } from './safe-markdown';
import yaml from 'yaml';
import type { KBNode, DisplayMode, NodeSource, Connection } from '@anokye-labs/kbexplorer-core';
import { isDocumentWithheld, isMarkdownDocument, readDocumentAccessLabel, splitIntoSections } from './parser';
import { isLabelWithheld } from './access';
import type { GHTreeItem } from './github-types';
import { normalizeRepoPath } from './withheld';
import { mapBounded } from './sources/inspect-markdown';

// ── nodemap.yaml schema ─────────────────────────────────────
// These describe the shape of a `nodemap.yaml` config file. They are
// engine-local (not part of `@anokye-labs/kbexplorer-core`'s domain types)
// since they encode this loader's own declarative mapping format rather than
// a knowledge-graph concept.

/** A single entry in nodemap.yaml */
export interface NodeMapEntry {
  id: string;
  title?: string;
  emoji?: string; // Fluent icon name
  cluster?: string;
  display?: DisplayMode;
  connections?: 'imports' | 'references' | Connection[];
  exclude?: string[];

  // Mapping modes (exactly one must be set)
  file?: string; // single file → 1 node
  files?: string[]; // multiple files → 1 merged node
  glob?: string; // glob pattern → N nodes
  directory?: string; // directory → 1 tree node

  // Split options (only with file:)
  split?: 'headings'; // split file at ## headings

  // Glob options
  each?: 'file'; // each match becomes a node
  titleFrom?: 'filename' | 'heading'; // how to derive title
}

/** Parsed nodemap.yaml */
export interface NodeMap {
  nodes: NodeMapEntry[];
}

// ── Helpers ────────────────────────────────────────────────

function basename(filePath: string): string {
  const name = filePath.split('/').pop() ?? filePath;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.substring(0, dot) : name;
}

function extname(filePath: string): string {
  const name = filePath.split('/').pop() ?? filePath;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.substring(dot) : '';
}

function isMarkdown(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return ext === '.md' || ext === '.mdx';
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderHtml(content: string, filePath: string): string {
  if (isMarkdown(filePath)) {
    return renderSafeMarkdown(content);
  }
  return `<pre><code>${escapeHtml(content)}</code></pre>`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getNodePath(node: KBNode): string | undefined {
  if (node.source.type === 'file') return node.source.path;
  if (node.source.type === 'authored') return node.source.file;
  return undefined;
}

/** Convert a simple glob pattern to a RegExp for exclude matching. */
function globToRegex(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*' && pattern[i + 1] === '*') {
      re += '.*';
      i += 1;
      if (pattern[i + 1] === '/') i += 1;
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

function matchesAnyGlob(path: string, patterns: string[]): boolean {
  return patterns.some(p => globToRegex(p).test(path));
}

// ── Node builder ───────────────────────────────────────────

function buildFileNode(
  id: string,
  title: string,
  filePath: string,
  content: string,
  entry: NodeMapEntry,
): KBNode {
  const isMd = isMarkdown(filePath);
  const display: DisplayMode | undefined =
    entry.display ?? (isMd ? undefined : 'code');
  const source: NodeSource = isMd
    ? { type: 'authored', file: filePath }
    : { type: 'file', path: filePath };

  return {
    id,
    title,
    cluster: entry.cluster ?? 'default',
    content: renderHtml(content, filePath),
    rawContent: content,
    ...(entry.emoji !== undefined ? { emoji: entry.emoji } : {}),
    ...(display !== undefined ? { display } : {}),
    derived: true,
    connections: [],
    identity: `urn:file:${filePath}`,
    source,
  };
}

// ── Processing modes ───────────────────────────────────────

/** Mode 1 & 2: single file, optionally split at ## headings. */
async function processSingleFile(
  entry: NodeMapEntry,
  readFile: (path: string) => Promise<string | null>,
  displayPath: (path: string) => string = path => path,
  toPhysicalPath: (path: string) => string = path => path,
): Promise<KBNode[]> {
  const filePath = toPhysicalPath(normalizeRepoPath(entry.file!));
  const content = await readFile(filePath);
  if (content === null) return [];

  const id = entry.id;
  const title = entry.title ?? basename(displayPath(filePath));

  if (entry.split === 'headings') {
    const isMd = isMarkdown(filePath);
    const source: NodeSource = isMd
      ? { type: 'authored', file: filePath }
      : { type: 'file', path: filePath };

    const sections = splitIntoSections(
      id,
      title,
      content,
      entry.cluster ?? 'default',
      entry.emoji ?? 'Document',
      source,
      [], // cross-ref nodes added in the connection-derivation pass
    );

    if (sections.length > 0) {
      if (entry.display) {
        const parent = sections.find(n => n.nodeType === 'parent');
        if (parent) parent.display = entry.display;
      }
      return sections;
    }
    // Fewer than 2 headings — fall through to single-node output
  }

  return [buildFileNode(id, title, filePath, content, entry)];
}

/** Mode 3: merge multiple files into one node. */
async function processMerge(
  entry: NodeMapEntry,
  readFile: (path: string, markdownMerged?: boolean) => Promise<string | null>,
  displayPath: (path: string) => string = path => path,
  toPhysicalPath: (path: string) => string = path => path,
): Promise<KBNode[]> {
  const files = entry.files!.map(file => toPhysicalPath(normalizeRepoPath(file)));
  const parts: string[] = [];
  const includedFiles: string[] = [];

  for (const filePath of files) {
    const content = await readFile(filePath, true);
    if (content === null) continue;
    const name = displayPath(filePath).split('/').pop() ?? filePath;
    parts.push(`## ${name}\n\n${content}`);
    includedFiles.push(filePath);
  }

  if (parts.length === 0) return [];

  const merged = parts.join('\n\n---\n\n');
  const html = renderSafeMarkdown(merged);
  const display: DisplayMode = entry.display ?? 'file-list';

  return [
    {
      id: entry.id,
      title: entry.title ?? entry.id,
      cluster: entry.cluster ?? 'default',
      content: html,
      rawContent: merged,
      ...(entry.emoji !== undefined ? { emoji: entry.emoji } : {}),
      display,
      derived: true,
      connections: [],
      source: { type: 'file', path: includedFiles[0]! },
    },
  ];
}

/** Mode 4: glob pattern → one node per matching file. */
async function processGlob(
  entry: NodeMapEntry,
  readFile: (path: string) => Promise<string | null>,
  listFiles?: (pattern: string) => Promise<string[]>,
  displayPath: (path: string) => string = path => path,
): Promise<KBNode[]> {
  if (!listFiles) return [];

  let paths = await listFiles(entry.glob!);

  if (entry.exclude?.length) {
    paths = paths.filter(p =>
      !matchesAnyGlob(p, entry.exclude!) && !matchesAnyGlob(displayPath(p), entry.exclude!));
  }

  const nodes: KBNode[] = [];
  for (const filePath of paths) {
    const content = await readFile(filePath);
    if (content === null) continue;

    const fileBase = basename(displayPath(filePath));
    const nodeId = `${entry.id}-${fileBase}`;

    let title: string;
    if (entry.titleFrom === 'heading') {
      const m = content.match(/^#\s+(.+)/m);
      title = m ? m[1]!.trim() : fileBase;
    } else {
      title = fileBase;
    }

    nodes.push(buildFileNode(nodeId, title, filePath, content, entry));
  }

  return nodes;
}

/** Mode 5: directory listing → one tree node. */
async function processDirectory(
  entry: NodeMapEntry,
  listDirectory?: (
    dir: string,
  ) => Promise<{ path: string; type: 'blob' | 'tree'; size?: number }[]>,
  displayPath: (path: string) => string = path => path,
  toPhysicalPath: (path: string) => string = path => path,
): Promise<KBNode[]> {
  if (!listDirectory) return [];

  const dir = toPhysicalPath(entry.directory!);
  const items = await listDirectory(dir);

  const lines = items.map(item => {
    const icon = item.type === 'tree' ? '📁' : '📄';
    const name = item.path.split('/').pop() ?? item.path;
    const size = item.size != null ? ` (${formatBytes(item.size)})` : '';
    return `${icon} ${name}${size}`;
  });

  const title = entry.title ?? displayPath(entry.directory!);
  const rawContent = `## ${title}\n\n${lines.join('\n')}`;
  const html = renderSafeMarkdown(rawContent);

  return [
    {
      id: entry.id,
      title,
      cluster: entry.cluster ?? 'default',
      content: html,
      rawContent,
      emoji: entry.emoji ?? 'Folder',
      display: entry.display ?? 'tree',
      derived: true,
      connections: [],
      source: { type: 'file', path: dir },
    },
  ];
}

// ── Connection derivation ──────────────────────────────────

/** Resolve a relative import path against the importing file's location. */
export function resolveImportPath(
  importPath: string,
  fromFile: string,
): string {
  const lastSlash = fromFile.lastIndexOf('/');
  const fromDir = lastSlash >= 0 ? fromFile.substring(0, lastSlash) : '';
  const combined = fromDir ? `${fromDir}/${importPath}` : importPath;
  const parts = combined.split('/');
  const resolved: string[] = [];

  for (const part of parts) {
    if (part === '.' || part === '') continue;
    if (part === '..') {
      if (resolved.length) resolved.pop();
      continue;
    }
    resolved.push(part);
  }

  return resolved.join('/');
}

/** Relative import/require specifiers as written in source code. */
function extractImportSpecifiers(content: string): string[] {
  const specifiers: string[] = [];

  // import ... from '...' (handles multiline destructured imports)
  for (const m of content.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
    const spec = m[1]!;
    if (spec.startsWith('.')) specifiers.push(spec);
  }

  // Side-effect imports: import '...'
  for (const m of content.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    const spec = m[1]!;
    if (spec.startsWith('.')) specifiers.push(spec);
  }

  // CommonJS require('...')
  for (const m of content.matchAll(
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  )) {
    const spec = m[1]!;
    if (spec.startsWith('.')) specifiers.push(spec);
  }

  return specifiers;
}

/** Extract relative import/require paths from source code. */
export function extractImportPaths(
  content: string,
  fromFile: string,
): string[] {
  return [...new Set(
    extractImportSpecifiers(content).map(spec => resolveImportPath(spec, fromFile)),
  )];
}

/** Look up a resolved import path in the path→nodeId map, trying common extensions. */
function findNodeIdByPath(
  resolved: string,
  pathToId: Map<string, string>,
): string | undefined {
  if (pathToId.has(resolved)) return pathToId.get(resolved);
  for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs']) {
    if (pathToId.has(resolved + ext)) return pathToId.get(resolved + ext);
  }
  for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
    if (pathToId.has(`${resolved}/index${ext}`))
      return pathToId.get(`${resolved}/index${ext}`);
  }
  return undefined;
}

/** Second pass: add connections to nodes based on each entry's `connections` spec. */
function deriveConnections(
  allNodes: KBNode[],
  entries: NodeMapEntry[],
  entryNodeIds: Map<string, string[]>,
  toLogicalPath: (path: string) => string = path => path,
): void {
  const pathToId = new Map<string, string>();
  const nodeById = new Map<string, KBNode>();
  for (const node of allNodes) {
    nodeById.set(node.id, node);
    const p = getNodePath(node);
    if (p) {
      for (const alias of new Set([p, toLogicalPath(p)])) {
        // Prefer authored nodes over file nodes for the same path.
        const existing = pathToId.get(alias);
        if (!existing || node.source.type === 'authored') {
          pathToId.set(alias, node.id);
        }
      }
    }
  }

  for (const entry of entries) {
    if (!entry.connections) continue;
    const nodeIds = entryNodeIds.get(entry.id) ?? [];

    // Explicit Connection[] — attach directly
    if (Array.isArray(entry.connections)) {
      for (const nodeId of nodeIds) {
        const node = nodeById.get(nodeId);
        if (node) node.connections.push(...entry.connections);
      }
      continue;
    }

    // 'imports' — scan for import/require statements
    if (entry.connections === 'imports') {
      for (const nodeId of nodeIds) {
        const node = nodeById.get(nodeId);
        if (!node) continue;
        const fromPath = getNodePath(node);
        if (!fromPath) continue;

        // Resolve from the logical location first, so imports that left a moved
        // project keep their pre-move target; fall back to the physical one.
        const logicalFromPath = toLogicalPath(fromPath);
        const imports = new Set(extractImportSpecifiers(node.rawContent).map(spec => {
          const logical = resolveImportPath(spec, logicalFromPath);
          return findNodeIdByPath(logical, pathToId)
            ? logical
            : resolveImportPath(spec, fromPath);
        }));
        for (const imp of imports) {
          const targetId = findNodeIdByPath(imp, pathToId);
          if (targetId && targetId !== nodeId) {
            node.connections.push({
              to: targetId,
              type: 'references',
              description: `Imports ${imp.split('/').pop() ?? imp}`,
              source: 'inferred',
            });
          }
        }
      }
      continue;
    }

    // 'references' — scan for mentions of other node titles/IDs
    if (entry.connections === 'references') {
      for (const nodeId of nodeIds) {
        const node = nodeById.get(nodeId);
        if (!node) continue;
        const lower = node.rawContent.toLowerCase();
        const seen = new Set(node.connections.map(c => c.to));

        for (const other of allNodes) {
          if (other.id === nodeId || seen.has(other.id)) continue;

          // Exact ID mention
          if (lower.includes(other.id.toLowerCase())) {
            node.connections.push({
              to: other.id,
              type: 'mentions',
              description: `Mentions ${other.title}`,
              source: 'inferred',
            });
            seen.add(other.id);
            continue;
          }

          // Title-word overlap (same heuristic as parser.ts)
          const words = other.title
            .toLowerCase()
            .split(/\s+/)
            .filter(w => w.length > 3);
          if (words.length === 0) continue;
          const hits = words.filter(w => lower.includes(w)).length;
          if (hits >= Math.ceil(words.length * 0.6)) {
            node.connections.push({
              to: other.id,
              type: 'mentions',
              description: `Mentions ${other.title}`,
              source: 'inferred',
            });
            seen.add(other.id);
          }
        }
      }
    }
  }
}

// ── Public API ──────────────────────────────────────────────

/**
 * Load and process a nodemap.yaml file.
 * Returns KBNode[] for all mapped entries.
 */
export async function loadNodeMap(
  nodemapRaw: string,
  readFile: (path: string) => Promise<string | null>,
  /**
   * Receives each entry's glob as declared. With path mappings, it should return
   * the physical paths whose physical or logical spelling matches.
   */
  listFiles?: (pattern: string) => Promise<string[]>,
  listDirectory?: (
    dir: string,
  ) => Promise<{ path: string; type: 'blob' | 'tree'; size?: number }[]>,
  /** How a repository path is shown when an entry has no explicit title. */
  displayPath?: (path: string) => string,
  /** Map physical repository paths to their logical graph paths. */
  toLogicalPath: (path: string) => string = path => path,
  /** Map logical nodemap paths back to the physical inventory used for I/O. */
  toPhysicalPath: (path: string) => string = path => path,
): Promise<KBNode[]> {
  const map = yaml.parse(nodemapRaw) as NodeMap;
  if (!map?.nodes?.length) return [];

  // Nodemap nodes carry no access label, so a withheld file is read as missing.
  const readVisible = async (path: string, markdownMerged = false): Promise<string | null> => {
    const content = await readFile(path);
    if (content === null) return null;
    return (markdownMerged
      ? isLabelWithheld(readDocumentAccessLabel(path, content))
      : isDocumentWithheld(path, content))
      ? null
      : content;
  };

  const allNodes: KBNode[] = [];
  const entryNodeIds = new Map<string, string[]>();

  for (const entry of map.nodes) {
    let nodes: KBNode[] = [];

    if (entry.file) {
      nodes = await processSingleFile(entry, readVisible, displayPath, toPhysicalPath);
    } else if (entry.files) {
      nodes = await processMerge(entry, readVisible, displayPath, toPhysicalPath);
    } else if (entry.glob && entry.each === 'file') {
      nodes = await processGlob(entry, readVisible, listFiles, displayPath);
    } else if (entry.directory) {
      nodes = await processDirectory(entry, listDirectory, displayPath, toPhysicalPath);
    }

    entryNodeIds.set(entry.id, nodes.map(n => n.id));
    allNodes.push(...nodes);
  }

  deriveConnections(allNodes, map.nodes, entryNodeIds, toLogicalPath);

  return allNodes;
}

/** Raw `nodemapFiles`/`nodemapDirs` maps a `RepoManifest` snapshot carries. */
export interface CollectedNodemapData {
  nodemapFiles: Record<string, string>;
  nodemapDirs: Record<string, GHTreeItem[]>;
  unavailableNodemapPaths: string[];
}

export type DirectoryMarkdownAccess = 'withheld' | 'unavailable' | 'public';

/**
 * Expand a nodemap.yaml's `file`/`files`/`glob`(`each: file`)/`directory`
 * entries against a file tree + IO callbacks, producing the raw
 * `nodemapFiles`/`nodemapDirs` maps a `RepoManifest` snapshot carries. Mirrors
 * kbexplorer-template's `collectNodemapData` in
 * `scripts/generate-manifest.js` (anokye-labs/kbexplorer-engine#23).
 *
 * Boundary-pure and IO-agnostic like {@link loadNodeMap}: the caller supplies
 * `readFile` (single-file read, `null` when missing) and `listDirectory`
 * (one-level directory listing), so the same shaping logic drives both a
 * local disk source and a remote GitHub-API source. Unlike `loadNodeMap` this
 * produces raw content maps (for manifest snapshots), not `KBNode[]`.
 */
export async function collectNodemapData(
  nodemapRaw: string,
  tree: GHTreeItem[],
  readFile: (path: string) => Promise<string | null>,
  listDirectory: (dir: string) => Promise<GHTreeItem[]>,
  toPhysicalPath: (path: string) => string = path => path,
  toLogicalPath: (path: string) => string = path => path,
  inspectDirectoryMarkdown?: (path: string) => Promise<DirectoryMarkdownAccess | undefined>,
): Promise<CollectedNodemapData> {
  let map: NodeMap;
  try {
    map = yaml.parse(nodemapRaw) as NodeMap;
  } catch {
    return { nodemapFiles: {}, nodemapDirs: {}, unavailableNodemapPaths: [] };
  }
  if (!map?.nodes?.length) return { nodemapFiles: {}, nodemapDirs: {}, unavailableNodemapPaths: [] };

  const nodemapFiles: Record<string, string> = {};
  const nodemapDirs: Record<string, GHTreeItem[]> = {};
  const unavailableNodemapPaths = new Set<string>();

  const collectFile = async (path: string): Promise<void> => {
    const content = await readFile(path);
    const normalized = normalizeRepoPath(path);
    if (content !== null) {
      nodemapFiles[path] = content;
      unavailableNodemapPaths.delete(normalized);
    } else if (isMarkdownDocument(normalized)) {
      unavailableNodemapPaths.add(normalized);
    }
  };

  const expandGlob = (pattern: string, exclude?: string[]): string[] => {
    const regex = globToRegex(pattern);
    let matches = tree
      .filter(e => e.type === 'blob' && (regex.test(e.path) || regex.test(toLogicalPath(e.path))))
      .map(e => e.path);
    if (exclude?.length) {
      matches = matches.filter(p =>
        !matchesAnyGlob(p, exclude) && !matchesAnyGlob(toLogicalPath(p), exclude));
    }
    return matches;
  };

  for (const entry of map.nodes) {
    if (entry.file) {
      const path = toPhysicalPath(normalizeRepoPath(entry.file));
      await collectFile(path);
    }
    if (entry.files) {
      for (const f of entry.files) {
        const path = toPhysicalPath(normalizeRepoPath(f));
        await collectFile(path);
      }
    }
    if (entry.glob && entry.each === 'file') {
      for (const match of expandGlob(entry.glob, entry.exclude)) {
        await collectFile(match);
      }
    }
    if (entry.directory) {
      const dir = toPhysicalPath(entry.directory);
      const items = await listDirectory(dir);
      nodemapDirs[dir] = items;
      const unread = items
        .filter(item => item.type === 'blob' && isMarkdownDocument(item.path))
        .map(item => normalizeRepoPath(item.path))
        .filter(path => nodemapFiles[path] === undefined);
      const access = inspectDirectoryMarkdown
        ? await mapBounded(unread, inspectDirectoryMarkdown)
        : unread.map(() => undefined);
      const pathsToRead: string[] = [];
      for (const [index, path] of unread.entries()) {
        if (access[index] === 'public') continue;
        if (access[index] === 'unavailable') {
          unavailableNodemapPaths.add(path);
          continue;
        }
        pathsToRead.push(path);
      }
      const contents = await mapBounded(pathsToRead, readFile);
      for (const [index, path] of pathsToRead.entries()) {
        const content = contents[index]!;
        if (content === null) {
          unavailableNodemapPaths.add(path);
        } else {
          unavailableNodemapPaths.delete(path);
          if (isDocumentWithheld(path, content)) nodemapFiles[path] = content;
        }
      }
    }
  }

  return { nodemapFiles, nodemapDirs, unavailableNodemapPaths: [...unavailableNodemapPaths] };
}
