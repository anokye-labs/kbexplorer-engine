/**
 * Content parser: transforms raw GitHub data into KBNode[] for the graph engine.
 *
 * Two modes:
 *   - authored: parses markdown files with YAML frontmatter
 *   - repo-aware: maps GitHub issues, PRs, README, and file tree to nodes
 */
import { renderSafeMarkdown } from './safe-markdown';
import yaml from 'yaml';
import type {
  KBAccessLabel,
  KBNode,
  KBConfig,
  Cluster,
  Connection,
  EdgeType,
  DisplayMode,
  PageTheme,
  SourceConfig,
} from '@anokye-labs/kbexplorer-core';
import { assignIdentity } from './identity';
import { isLabelWithheld, readAccessLabel } from './access';
import type { GHIssue, GHTreeItem } from './github-types';
import type { EngineEnv } from './env';
import { DEFAULT_CONFIG } from './default-config';
import { fetchFile, fetchTree, fetchFiles, fetchIssues, type CacheStore } from './github-client';

const DATE_FORMAT = { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' } satisfies Intl.DateTimeFormatOptions;

// ── Authored mode ──────────────────────────────────────────

interface AuthoredFrontmatter {
  id: string;
  title: string;
  emoji?: string;
  cluster: string;
  image?: string;
  sprite?: string;
  parent?: string;
  derived?: boolean;
  display?: DisplayMode;
  connections?: unknown;
  accent?: string;
  tokens?: Partial<Record<string, string>>;
  theme?: string;
  /**
   * Optional explicit node identity. When present it wins over the synthesized
   * `urn:content:<id>` scheme (see {@link assignIdentity}); this lets an author
   * pin a stable cross-source identity such as `kg://person/jane-doe`. Absent →
   * the synthesized identity is used, unchanged.
   */
  identity?: string;
  /** Optional label-only access descriptor (#445) — see readAccessLabel. */
  access?: unknown;
}

/**
 * Build a node's optional per-page theme from its frontmatter. Returns
 * `undefined` when no `accent`/`tokens`/`theme` field is present (or none is a
 * usable value), so unthemed nodes carry no `pageTheme` and behave exactly as
 * before. Values are normalized defensively since frontmatter is untrusted.
 */
function buildPageTheme(fm: Partial<AuthoredFrontmatter>): PageTheme | undefined {
  const page: PageTheme = {};
  if (typeof fm.accent === 'string' && fm.accent.trim()) page.accent = fm.accent.trim();
  if (typeof fm.theme === 'string' && fm.theme.trim()) page.theme = fm.theme.trim();
  if (fm.tokens && typeof fm.tokens === 'object' && !Array.isArray(fm.tokens)) {
    const tokens: Record<string, string> = {};
    for (const [k, v] of Object.entries(fm.tokens)) {
      if (typeof v === 'string') tokens[k] = v;
    }
    if (Object.keys(tokens).length > 0) page.tokens = tokens;
  }
  return page.accent || page.theme || page.tokens ? page : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function normalizeText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeWeight(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const numeric = Number(trimmed);
  return Number.isFinite(numeric) ? numeric : undefined;
}

function parseAuthoredConnections(value: unknown): Connection[] {
  if (!Array.isArray(value)) return [];
  const connections: Connection[] = [];
  for (const item of value) {
    const conn = asRecord(item);
    if (!conn) continue;
    const to = normalizeText(conn.to);
    if (!to) continue;
    const type = normalizeText(conn.type) as EdgeType | undefined;
    const relation = normalizeText(conn.relation);
    const weight = normalizeWeight(conn.weight);
    connections.push({
      to,
      type: type ?? 'frontmatter',
      description: typeof conn.description === 'string' ? conn.description : '',
      source: 'frontmatter',
      ...(weight !== undefined ? { weight } : {}),
      ...(relation ? { relation } : {}),
    });
  }
  return connections;
}

/** Parse YAML frontmatter from a markdown string (no Buffer dependency). */
function parseFrontmatter(raw: string): { data: Record<string, unknown>; content: string; unparsed?: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { data: {}, content: raw };
  try {
    const data = yaml.parse(match[1]!) as Record<string, unknown>;
    return { data: data ?? {}, content: match[2]! };
  } catch {
    return { data: {}, content: raw, unparsed: match[1]! };
  }
}

/**
 * Read the access label from a file's frontmatter.
 *
 * Every path that decides whether a file may be shown reads it here, so the
 * graph, the rich-Markdown provider and the manifest agree. A byte-order mark or
 * a missing final newline doesn't hide the label. A label with nothing readable
 * in it, or in frontmatter that isn't valid YAML, is no label, as before, but the
 * build says so because it is probably a mistake.
 */
export function readDocumentAccessLabel(path: string, raw: string): KBAccessLabel | undefined {
  const { data, unparsed } = parseFrontmatter(`${raw.replace(/^\uFEFF/, '')}\n`);
  const label = readAccessLabel(data.access);
  const isBlank = data.access == null || data.access === ''
    || (typeof data.access === 'object' && Object.keys(data.access).length === 0);
  if ((!label && !isBlank) || (unparsed && /^access\s*:/m.test(unparsed))) {
    console.warn(`[kbexplorer] ${path}: the access label can't be read, so this file is treated as unlabeled.`);
  }
  return label;
}

/**
 * True when a file's frontmatter labels it withheld. The extension doesn't
 * matter: a nodemap merge or a custom source can render any file as Markdown.
 */
export function isDocumentWithheld(path: string, raw: string): boolean {
  return isLabelWithheld(readDocumentAccessLabel(path, raw));
}

/** The files, keyed by path, that aren't withheld. */
export function omitWithheldFiles(files: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(files).filter(([path, raw]) => !isDocumentWithheld(path, raw)));
}

function resolveParentRelativePath(source: string, target: string): string | undefined {
  if (!target.startsWith('../')) return target;
  const parts = source.split('/');
  parts.pop();
  for (const part of target.split('/')) {
    if (part === '..') {
      if (!parts.length) return undefined;
      parts.pop();
    } else if (part && part !== '.') {
      parts.push(part);
    }
  }
  return parts.join('/');
}

function urlTokenEnd(content: string, start: number, afterPrefix: number): number {
  // Markdown destinations can contain balanced parentheses before their closing delimiter.
  const markdownDestination = content.slice(Math.max(0, start - 2), start) === '](';
  let depth = 0;
  let end = afterPrefix;
  while (end < content.length && !/[\s<>"`]/u.test(content[end]!)) {
    const char = content[end]!;
    if (markdownDestination) {
      if (char === '\\' && end + 1 < content.length) {
        end += 2;
        continue;
      }
      if (char === '(') depth++;
      if (char === ')') {
        if (depth === 0) break;
        depth--;
      }
    }
    end++;
  }
  return end;
}

export function parseMarkdownFile(
  path: string,
  raw: string,
  toLogicalPath?: (path: string) => string,
  logicalFiles?: ReadonlySet<string>,
): KBNode {
  const { data, content } = parseFrontmatter(raw);
  const fm = data as Partial<AuthoredFrontmatter>;

  const logicalPath = toLogicalPath?.(path) ?? path;
  const resolveTarget = (target: string, translate = true): string | undefined => {
    const logical = resolveParentRelativePath(logicalPath, target);
    const mapped = logical === undefined ? undefined : (toLogicalPath?.(logical) ?? logical);
    if (!target.startsWith('../') || !logicalFiles || (mapped && logicalFiles.has(mapped))) {
      return translate ? mapped : logical;
    }
    const physical = resolveParentRelativePath(path, target);
    const physicalTarget = physical === undefined ? undefined : (toLogicalPath?.(physical) ?? physical);
    if (physicalTarget && logicalFiles.has(physicalTarget)) return translate ? physicalTarget : physical;
    return translate ? mapped : logical;
  };
  const id = fm.id ?? logicalPath.replace(/\.md$/, '').replace(/.*\//, '');
  const html = renderSafeMarkdown(content);

  // Start with sanitized frontmatter connections.
  const connections: Connection[] = parseAuthoredConnections(fm.connections);

  // Extract inline markdown links: [text](target)
  const connectedTo = new Set(connections.map(c => c.to));
  for (const m of content.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
    const rawTarget = m[2]!.trim();
    if (/^(?:https?:|[a-z][a-z\d+.-]*:\/\/)/i.test(rawTarget) || rawTarget.startsWith('#') || rawTarget.startsWith('/')) continue;
    const logicalTarget = resolveTarget(rawTarget, false);
    if (!logicalTarget) continue;
    if (logicalTarget.match(/\.(png|jpg|jpeg|gif|svg|webp)$/i)) continue;
    if (connectedTo.has(logicalTarget)) continue;
    connections.push({ to: logicalTarget, type: 'references', description: m[1]!, source: 'inline' });
    connectedTo.add(logicalTarget);
  }

  // Extract file path references: src/path/file.ts, scripts/file.js, etc.
  const tokens = /(?<![\p{L}\p{N}\p{M}_@.+/-])(?:https?:|[a-z][a-z\d+.-]*:\/\/|\/?[\p{L}\p{N}\p{M}_@.+-]+(?:\/[\p{L}\p{N}\p{M}_@.+-]+)+)/giu;
  for (let m = tokens.exec(content); m; m = tokens.exec(content)) {
    if (/^(?:https?:|[a-z][a-z\d+.-]*:\/\/)/i.test(m[0])) {
      tokens.lastIndex = urlTokenEnd(content, m.index, tokens.lastIndex);
      continue;
    }
    const candidate = m[0].startsWith('./') ? m[0].slice(2) : m[0].replace(/^\//, '');
    let end = candidate.length;
    while (candidate[end - 1] === '.') end--;
    const filePath = resolveTarget(candidate.slice(0, end));
    if (!filePath) continue;
    const parts = filePath.split('/');
    if (!parts.slice(0, -1).some(part => ['src', 'scripts', 'content', 'public'].includes(part))) continue;
    if (!/\.[\p{L}\p{N}_]+$/u.test(parts[parts.length - 1]!)) continue;
    const fileNodeId = `file-${filePath}`;
    if (connectedTo.has(fileNodeId)) continue;
    connections.push({ to: fileNodeId, type: 'references', description: `References ${filePath}`, source: 'inferred' });
    connectedTo.add(fileNodeId);
  }

  // Implicit link back to source file
  const sourceFileId = `file-${logicalPath}`;
  if (!connectedTo.has(sourceFileId)) {
    connections.push({ to: sourceFileId, type: 'derived_from', description: 'Derived from', source: 'inferred' });
  }

  const node: KBNode = {
    id,
    title: fm.title ?? id,
    cluster: fm.cluster ?? 'default',
    content: html,
    rawContent: content,
    ...(fm.emoji !== undefined ? { emoji: fm.emoji } : {}),
    ...(fm.image !== undefined ? { image: fm.image } : {}),
    ...(fm.sprite !== undefined ? { sprite: fm.sprite } : {}),
    ...(fm.parent !== undefined ? { parent: fm.parent } : {}),
    derived: fm.derived === true,
    ...(fm.display !== undefined ? { display: fm.display } : {}),
    connections,
    source: { type: 'authored', file: path },
  };
  const pageTheme = buildPageTheme(fm);
  if (pageTheme) node.pageTheme = pageTheme;
  // Label-only access descriptor (#445): carried on the node so the assembly
  // gate (buildGraph → filterAccessWithheld) can withhold labeled-sensitive
  // docs from render + search. Absent or unreadable → unlabeled.
  const access = readDocumentAccessLabel(path, raw);
  if (access) node.access = access;
  // An explicit frontmatter `identity` wins over the synthesized
  // `urn:content:<id>` scheme; otherwise fall back to the assigned identity.
  if (typeof fm.identity === 'string' && fm.identity.trim()) {
    node.identity = fm.identity.trim();
  } else {
    const identity = assignIdentity(node);
    if (identity !== undefined) node.identity = identity;
  }
  return node;
}

// ── Repo-aware mode (slice 4/5): GitHub-client-backed loaders ──────────────
//
// `loadAuthoredContent`, `loadRepoContent`, and `loadConfig` were deferred in
// slice 1 because they call the live GitHub REST client, which had not yet
// migrated to this package. With `./github-client` now in place (a cache-free,
// runtime-agnostic port), they land here. Each takes an optional `EngineEnv`
// that is forwarded to the client so callers can inject a GitHub API base
// without any build-time env coupling.

/** Load authored content from a content directory in the repo. */
export async function loadAuthoredContent(
  source: SourceConfig,
  contentPath: string,
  env?: EngineEnv,
  cache?: CacheStore,
): Promise<KBNode[]> {
  const tree = await fetchTree(source, contentPath, env, cache);
  const mdFiles = tree
    .filter(item => item.type === 'blob' && item.path.endsWith('.md'))
    .map(item => item.path);

  const files = await fetchFiles(source, mdFiles, env, cache);
  const nodes: KBNode[] = [];

  for (const [path, content] of files) {
    try {
      nodes.push(parseMarkdownFile(path, content));
    } catch {
      console.warn(`[kbexplorer] Failed to parse ${path}, skipping`);
    }
  }

  return nodes;
}

// ── Repo-aware mode ────────────────────────────────────────

/** Fluent icon name mapping for issue types / labels. */
const ISSUE_TYPE_ICON: Record<string, string> = {
  epic: 'Flag',
  feature: 'Sparkle',
  task: 'Wrench',
  bug: 'Bug',
  enhancement: 'Lightbulb',
  documentation: 'Document',
  question: 'QuestionCircle',
};

function issueIcon(labels: string[]): string {
  for (const label of labels) {
    const lower = label.toLowerCase();
    if (ISSUE_TYPE_ICON[lower]) return ISSUE_TYPE_ICON[lower];
  }
  return 'Pin';
}

/** Extract issue cross-references (#N) from body text. */
export function extractIssueRefs(body: string | null): number[] {
  if (!body) return [];
  const matches = body.matchAll(/#(\d+)/g);
  return [...matches].map(m => Number(m[1]));
}

/**
 * Options for {@link issueToNode}. When `knownNumbers` is provided, only `#N`
 * references that resolve to an existing issue or pull request emit an edge —
 * this kills the phantom cross-reference edges that otherwise inflate the
 * graph by hundreds of dangling targets (#NNN refs to PRs/issues that don't
 * exist in this manifest).
 */
export interface IssueToNodeOptions {
  /** Set of valid issue numbers in this repo (for filtering #N cross-refs). */
  knownIssueNumbers?: Set<number>;
  /** Set of valid PR numbers in this repo (for filtering #N cross-refs). */
  knownPrNumbers?: Set<number>;
  /** Repository node id — issue is linked to this with a `tracked-in` edge. */
  repoNodeId?: string;
}

export function issueToNode(issue: GHIssue, options: IssueToNodeOptions = {}): KBNode {
  const labels = issue.labels.map(l => l.name);
  // All issues share the same `work` cluster. GitHub labels are open-ended
  // (#NNN ⇒ 28 clusters in the legend pre-fix). Labels still travel on the node
  // for filters, badges, and search; they just don't fragment the legend.
  const cluster = 'work';
  const body = issue.body ?? '';

  // Remap GitHub issue/PR links to graph node links
  const remappedBody = body
    .replace(/https?:\/\/github\.com\/[^/]+\/[^/]+\/issues\/(\d+)/g, (_m, num) => `issue-${num}`)
    .replace(/https?:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/g, (_m, num) => `pr-${num}`)

  const refs = extractIssueRefs(body);

  // Build rich metadata header
  const stateEmoji = issue.state === 'open' ? '🟢' : '🟣';
  const labelBadges = labels.map(l => `\`${l}\``).join(' ');
  const assigneeList = issue.assignees?.length
    ? issue.assignees.map(a => `@${a.login}`).join(', ')
    : '';
  const created = new Date(issue.created_at).toLocaleDateString('en-US', DATE_FORMAT);
  const updated = new Date(issue.updated_at).toLocaleDateString('en-US', DATE_FORMAT);

  const metaLines = [
    `${stateEmoji} **${issue.state.toUpperCase()}** · #${issue.number}`,
    labelBadges ? `Labels: ${labelBadges}` : '',
    assigneeList ? `Assignees: ${assigneeList}` : '',
    `Created: ${created} · Updated: ${updated}`,
    `[View on GitHub ↗](${issue.html_url})`,
  ].filter(Boolean).join('\n\n');

  const fullContent = `${metaLines}\n\n---\n\n${remappedBody}`;
  const html = renderSafeMarkdown(fullContent);

  // Build connections — only emit edges that resolve to a real node.
  // `#NNN` is ambiguous (issue or PR), so try both when both sets are known.
  const connections: Connection[] = [];
  const seen = new Set<string>();
  const { knownIssueNumbers, knownPrNumbers, repoNodeId } = options;
  for (const n of refs) {
    if (n === issue.number) continue; // skip self-reference
    if (knownIssueNumbers && knownIssueNumbers.has(n)) {
      const to = `issue-${n}`;
      if (!seen.has(to)) {
        connections.push({ to, type: 'cross_references', description: `References #${n}`, source: 'inline' });
        seen.add(to);
      }
    } else if (knownPrNumbers && knownPrNumbers.has(n)) {
      const to = `pr-${n}`;
      if (!seen.has(to)) {
        connections.push({ to, type: 'cross_references', description: `References #${n}`, source: 'inline' });
        seen.add(to);
      }
    } else if (!knownIssueNumbers && !knownPrNumbers) {
      // Backward compatibility — when no known sets are provided we keep the
      // legacy behaviour (emit a best-effort issue edge) so callers that don't
      // know the catalogue still work. New callers should pass knownIssueNumbers.
      const to = `issue-${n}`;
      if (!seen.has(to)) {
        connections.push({ to, type: 'cross_references', description: `References #${n}`, source: 'inline' });
        seen.add(to);
      }
    }
  }

  // Always anchor the issue to the repository so it has a typed structural edge
  // — without this, issues that don't reference each other become orphans and
  // the repository node looks isolated in the constellation.
  if (repoNodeId) {
    connections.push({
      to: repoNodeId,
      type: 'contains',
      relation: 'tracked-in',
      description: 'Tracked in repository',
      source: 'inferred',
    });
  }

  const node: KBNode = {
    id: `issue-${issue.number}`,
    title: issue.title,
    cluster,
    content: html,
    rawContent: fullContent,
    emoji: issueIcon(labels),
    connections,
    source: { type: 'issue', number: issue.number, state: issue.state, labels },
  };
  if (repoNodeId) node.parent = repoNodeId;
  const issueIdentity = assignIdentity(node);
  if (issueIdentity !== undefined) node.identity = issueIdentity;
  return node;
}

/** Split a markdown file into parent + section nodes at ## headings. */
function containsDirectoryPathMention(text: string, path: string): boolean {
  const normalized = path.toLowerCase().replace(/\/+$/, '');
  if (!normalized) return false;
  let start = 0;
  while ((start = text.indexOf(normalized, start)) !== -1) {
    const before = text[start - 1];
    const after = text[start + normalized.length];
    const isPathChar = (value: string | undefined) =>
      value !== undefined && /[\p{L}\p{N}_.-]/u.test(value);
    if (!isPathChar(before) && (after === '/' || !isPathChar(after))) return true;
    start += 1;
  }
  return false;
}

/** Match a mapped physical spelling of a real file-tree directory node. */
export function directoryPathMentioned(
  text: string,
  node: KBNode,
  toPhysicalPath?: (path: string) => string,
): boolean {
  if (!toPhysicalPath || !node.id.startsWith('dir-') || node.source.type !== 'file') return false;
  const logical = node.id.slice('dir-'.length);
  const physical = toPhysicalPath(logical);
  return physical !== logical && containsDirectoryPathMention(text.toLowerCase(), physical);
}

export function splitIntoSections(
  parentId: string,
  parentTitle: string,
  rawContent: string,
  cluster: string,
  emoji: string,
  source: KBNode['source'],
  allNodes: KBNode[],
  toPhysicalPath?: (path: string) => string,
): KBNode[] {
  const lines = rawContent.split('\n');
  const sections: { title: string; lines: string[] }[] = [];
  let currentSection: { title: string; lines: string[] } | null = null;
  const introLines: string[] = [];

  for (const line of lines) {
    const headingMatch = line.match(/^##\s+(.+)/);
    if (headingMatch) {
      if (currentSection) sections.push(currentSection);
      currentSection = { title: headingMatch[1]!.trim(), lines: [] };
    } else if (currentSection) {
      currentSection.lines.push(line);
    } else {
      introLines.push(line);
    }
  }
  if (currentSection) sections.push(currentSection);

  // If fewer than 2 sections, don't split — return single node
  if (sections.length < 2) return [];

  const result: KBNode[] = [];
  const introContent = introLines.join('\n').trim();
  const introHtml = introContent ? renderSafeMarkdown(introContent) : '';

  // Parent node — contains intro text, connects to all sections
  const sectionIds = sections.map((s, i) => `${parentId}/${slugify(s.title, i)}`);
  const parentNode: KBNode = {
    id: parentId,
    title: parentTitle,
    cluster,
    content: introHtml,
    rawContent: introContent,
    emoji,
    nodeType: 'parent',
    connections: sectionIds.map(sid => ({ to: sid, type: 'contains' as const, description: 'Contains', source: 'inferred' as const })),
    source,
  };

  // Content-based connections from parent to other existing nodes
  const lower = rawContent.toLowerCase();
  for (const n of allNodes) {
    if (n.id === parentId) continue;
    const titleWords = n.title.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    if (titleWords.length === 0) continue;
    const matchCount = titleWords.filter(w => lower.includes(w)).length;
    if (matchCount >= Math.ceil(titleWords.length * 0.6)) {
      parentNode.connections.push({ to: n.id, type: 'mentions', description: 'Mentions', source: 'inferred' });
    }
  }

  result.push(parentNode);

  // Section nodes
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i]!;
    const sectionId = sectionIds[i]!;
    const sectionBody = s.lines.join('\n').trim();
    const sectionHtml = sectionBody ? renderSafeMarkdown(sectionBody) : '';
    const sectionNode: KBNode = {
      id: sectionId,
      title: s.title,
      cluster,
      content: sectionHtml,
      rawContent: sectionBody,
      emoji,
      parent: parentId,
      nodeType: 'section',
      connections: [],
      source,
    };

    // Cross-reference other sections via #N or title mentions
    const sLower = sectionBody.toLowerCase();
    const refs = extractIssueRefs(sectionBody);
    for (const num of refs) {
      const refId = `issue-${num}`;
      if (allNodes.some(n => n.id === refId)) {
        sectionNode.connections.push({ to: refId, type: 'cross_references', description: `References #${num}`, source: 'inline' });
      }
    }
    // Link to directories mentioned
    for (const n of allNodes) {
      if (n.source.type === 'file') {
        const dirName = n.title.replace(/\/$/, '').toLowerCase();
        if (
          sLower.includes(`${dirName}/`)
          || sLower.includes(`\`${dirName}\``)
          || directoryPathMentioned(sectionBody, n, toPhysicalPath)
        ) {
          sectionNode.connections.push({ to: n.id, type: 'references', description: `References ${n.title}`, source: 'inferred' });
        }
      }
    }

    result.push(sectionNode);
  }

  return result;
}

function slugify(title: string, idx: number): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return slug || `section-${idx}`;
}
/** Key file extensions worth surfacing as individual nodes. */
const KEY_EXTENSIONS = new Set(['.ts', '.tsx', '.md', '.json', '.yaml', '.yml', '.css']);
const SKIP_FILES = new Set(['package-lock.json', '.gitignore', '.eslintrc.json']);

export interface FileTreeOptions {
  /** Repository-relative directory depth. Defaults to the legacy two-level grouping. */
  maxDirectoryDepth?: number;
  /**
   * Repository-relative directories (for example `packages/app`) that directory
   * depth is counted from, so a relocated project keeps the grouping it had at
   * the repository root. Paths outside these roots are unaffected; node ids and
   * paths stay repository-relative. The longest matching root wins.
   */
  groupingRoots?: string[];
}

function assertGroupingRoots(roots: string[]): void {
  for (const root of roots) {
    if (root.includes('\\') || root.split('/').some(part => part === '' || part === '.' || part === '..')) {
      throw new RangeError(`groupingRoots entries must be repository-relative directories: "${root}"`);
    }
  }
}

/** Build nodes from the file tree: repo root + directories + key files. */
export function treeToNodes(
  tree: GHTreeItem[], repoName: string, excludePaths?: string[], options: FileTreeOptions = {},
): KBNode[] {
  const maxDepth = options.maxDirectoryDepth ?? 2;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) {
    throw new RangeError('maxDirectoryDepth must be a positive safe integer');
  }
  const groupingRoots = options.groupingRoots ?? [];
  assertGroupingRoots(groupingRoots);
  const roots = [...groupingRoots].sort((a, b) => b.length - a.length);
  const rootOf = (path: string) => roots.find(root => path.startsWith(`${root}/`));
  const groupOf = (path: string): string => {
    const parts = path.split('/');
    const root = rootOf(path);
    const base = root ? root.split('/').length : 0;
    return parts.slice(0, Math.min(base + maxDepth, parts.length - 1)).join('/');
  };
  const nodes: KBNode[] = [];
  const dirs = new Map<string, GHTreeItem[]>();
  const excludeSet = new Set(excludePaths ?? []);

  for (const item of tree) {
    if (item.path.startsWith('.')) continue;
    const parts = item.path.split('/');
    if (parts[0]!.startsWith('.')) continue;
    if (excludeSet.has(parts[0]!)) continue; // skip authored content dirs
    if (item.type === 'tree') continue;

    const dirPath = groupOf(item.path);
    if (dirPath) {
      // Deeper and rooted grouping emit real ancestors so containment stays connected.
      const root = rootOf(item.path);
      const ancestorDepth = maxDepth > 2 || root
        ? dirPath.split('/').length - 1
        : 0;
      for (let depth = 1; depth <= ancestorDepth; depth++) {
        const ancestor = parts.slice(0, depth).join('/');
        if (!dirs.has(ancestor)) dirs.set(ancestor, []);
      }
      if (!dirs.has(dirPath)) dirs.set(dirPath, []);
      dirs.get(dirPath)!.push(item);
    }
  }

  // Repo root node
  const topDirs = [...dirs.keys()].filter(d => !d.includes('/'));
  const rootFiles = tree.filter(i => i.type === 'blob' && !i.path.includes('/') && !i.path.startsWith('.'));
  const rootContent = `## ${repoName}\n\n${topDirs.length} directories, ${rootFiles.length} root files`;
  const rootHtml = renderSafeMarkdown(rootContent);
  const rootNode: KBNode = {
    id: 'repo-root',
    title: repoName,
    cluster: 'infra',
    content: rootHtml,
    rawContent: rootContent,
    emoji: 'Folder',
    nodeType: 'parent',
    connections: [],
    source: { type: 'file', path: '/' },
  };
  const rootIdentity = assignIdentity(rootNode);
  if (rootIdentity !== undefined) rootNode.identity = rootIdentity;
  nodes.push(rootNode);

  // Directory nodes — top-level are children of repo-root
  for (const [dirPath, files] of dirs) {
    const depth = dirPath.split('/').length;
    const parentId = depth === 1 ? 'repo-root' : `dir-${dirPath.slice(0, dirPath.lastIndexOf('/'))}`;
    const fileList = files.slice(0, 15).map(f => `- \`${f.path}\``).join('\n');
    const content = `## ${dirPath}/\n\n${files.length} files\n\n${fileList}`;
    const html = renderSafeMarkdown(content);
    const root = rootOf(dirPath);
    const groupingDepth = depth - (root ? root.split('/').length : 0);

    nodes.push({
      id: `dir-${dirPath}`,
      title: `${dirPath}/`,
      cluster: 'infra',
      content: html,
      rawContent: content,
      emoji: 'Folder',
      parent: parentId,
      nodeType: groupingDepth === 1 ? 'parent' : 'section',
      connections: [],
      identity: `urn:file:${dirPath}`,
      source: { type: 'file', path: dirPath },
    });
  }

  // File nodes inside directories (key source files)
  for (const item of tree) {
    if (item.type !== 'blob') continue;
    if (item.path.startsWith('.')) continue;
    const parts = item.path.split('/');
    if (parts[0]!.startsWith('.')) continue;
    if (excludeSet.has(parts[0]!)) continue; // skip authored content files
    if (SKIP_FILES.has(parts[parts.length - 1]!)) continue;
    const ext = '.' + item.path.split('.').pop()?.toLowerCase();
    if (!KEY_EXTENSIONS.has(ext)) continue;
    if (item.path === 'README.md') continue;

    const dirPath = groupOf(item.path);
    const parentDir = dirPath ? `dir-${dirPath}` : 'repo-root';

    nodes.push({
      id: `file-${item.path}`,
      title: parts[parts.length - 1]!,
      cluster: 'infra',
      content: `<p><code>${item.path}</code></p>`,
      rawContent: item.path,
      emoji: 'Document',
      parent: parentDir,
      nodeType: 'section',
      connections: [],
      identity: `urn:file:${item.path}`,
      source: { type: 'file', path: item.path },
    });
  }

  return nodes;
}

/** Load repo-aware content: issues, README, and directory structure. */
export async function loadRepoContent(source: SourceConfig, env?: EngineEnv, cache?: CacheStore): Promise<KBNode[]> {
  const [issues, tree, readme] = await Promise.all([
    fetchIssues(source, env, cache).catch(() => [] as GHIssue[]),
    fetchTree(source, undefined, env, cache).catch(() => [] as GHTreeItem[]),
    fetchFile(source, 'README.md', env, cache).catch(() => null),
  ]);

  const nodes: KBNode[] = [];

  // Pre-compute the valid issue/PR id sets so issueToNode can filter phantom
  // #NNN references (this used to produce hundreds of dangling edges).
  const knownIssueNumbers = new Set(issues.filter(i => !(i as { pull_request?: unknown }).pull_request).map(i => i.number));
  const knownPrNumbers = new Set(issues.filter(i => (i as { pull_request?: unknown }).pull_request).map(i => i.number));
  const issueNodes = issues.map(i => issueToNode(i, {
    knownIssueNumbers,
    knownPrNumbers,
    repoNodeId: 'repo-meta',
  }));
  const dirNodes = treeToNodes(tree, source.repo);

  nodes.push(...issueNodes);
  nodes.push(...dirNodes);

  // README as a single node with content-based connections
  if (readme && !isDocumentWithheld('README.md', readme)) {
    const readmeConns: Connection[] = [];
    const lower = readme.toLowerCase();
    const issueRefs = extractIssueRefs(readme);
    for (const num of issueRefs) {
      const id = `issue-${num}`;
      if (issueNodes.some(n => n.id === id)) {
        readmeConns.push({ to: id, type: 'cross_references', description: `References #${num}`, source: 'inline' });
      }
    }
    for (const node of issueNodes) {
      if (readmeConns.some(c => c.to === node.id)) continue;
      const titleWords = node.title.toLowerCase().split(/\s+/).filter(w => w.length > 3);
      if (titleWords.length === 0) continue;
      const matchCount = titleWords.filter(w => lower.includes(w)).length;
      if (matchCount >= Math.ceil(titleWords.length * 0.6)) {
        readmeConns.push({ to: node.id, type: 'mentions', description: 'Mentions', source: 'inferred' });
      }
    }
    for (const dir of dirNodes) {
      const dirName = dir.title.replace(/\/$/, '');
      if (lower.includes(`${dirName}/`) || lower.includes(`\`${dirName}\``)) {
        readmeConns.push({ to: dir.id, type: 'references', description: `References ${dirName}/`, source: 'inferred' });
      }
    }
    readmeConns.push({ to: 'repo-root', type: 'contains', description: 'Documents', source: 'inferred' });

    // Extract inline markdown links from README body: [text](target)
    const readmeConnectedTo = new Set(readmeConns.map(c => c.to));
    for (const m of readme.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
      const target = m[2]?.trim();
      if (!target) continue;
      if (target.startsWith('http') || target.startsWith('#') || target.startsWith('/')) continue;
      if (target.match(/\.(png|jpg|jpeg|gif|svg|webp|md)$/i)) continue;
      if (readmeConnectedTo.has(target)) continue;
      readmeConns.push({ to: target, type: 'references', description: m[1] ?? '', source: 'inline' });
      readmeConnectedTo.add(target);
    }

    const html = renderSafeMarkdown(readme);
    nodes.push({
      id: 'readme', title: 'README', cluster: 'docs',
      content: html, rawContent: readme, emoji: 'Document',
      parent: 'repo-root',
      identity: 'urn:content:readme',
      connections: readmeConns, source: { type: 'readme' },
    });
  }

  // Split issues with 2+ headings into parent + section nodes
  const expandedIssues: KBNode[] = [];
  for (const node of issueNodes) {
    const sectionNodes = splitIntoSections(
      node.id, node.title, node.rawContent, node.cluster, node.emoji ?? 'Pin',
      node.source, [...issueNodes, ...dirNodes],
    );
    if (sectionNodes.length > 0) {
      // Replace flat issue with parent + sections
      const idx = nodes.indexOf(node);
      if (idx >= 0) nodes.splice(idx, 1);
      expandedIssues.push(...sectionNodes);
    }
  }
  nodes.push(...expandedIssues);

  // Auto-link: issues → directories mentioned in their body
  const dirNames = dirNodes.map(d => d.title.replace(/\/$/, '')); // e.g. "src", "public"
  for (const node of issueNodes) {
    for (let i = 0; i < dirNames.length; i++) {
      const dir = dirNames[i];
      const dirNode = dirNodes[i];
      if (!dir || !dirNode) continue;
      if (node.rawContent && (
        node.rawContent.includes(`${dir}/`) ||
        node.rawContent.includes(`\`${dir}\``) ||
        node.rawContent.toLowerCase().includes(dir.toLowerCase())
      )) {
        node.connections.push({ to: dirNode.id, type: 'references', description: `References ${dir}/`, source: 'inferred' });
      }
    }
  }

  return nodes;
}

// ── Cluster extraction ─────────────────────────────────────

/** Extract cluster definitions from nodes + config. */
export function extractClusters(
  nodes: KBNode[],
  config: KBConfig
): Cluster[] {
  const configClusters = new Map(
    Object.entries(config.clusters).map(([id, c]) => [id, { id, ...c }])
  );

  // Auto-generate cluster colors for clusters not in config
  const palette = [
    '#E8A838', '#4A9CC8', '#8CB050', '#C07840',
    '#D4A050', '#5A98A8', '#9A8A78', '#C04040',
    '#A86FDF', '#39FF14', '#FF6B6B', '#4ECDC4',
  ];
  let colorIdx = 0;

  const seenIds = new Set<string>();
  for (const node of nodes) {
    if (!seenIds.has(node.cluster)) {
      seenIds.add(node.cluster);
      if (!configClusters.has(node.cluster)) {
        configClusters.set(node.cluster, {
          id: node.cluster,
          name: node.cluster
            .split(/[-_]/)
            .map(w => w.length <= 3 ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))
            .join(' '),
          color: palette[colorIdx % palette.length]!,
        });
        colorIdx++;
      }
    }
  }

  return [...configClusters.values()];
}

/** Try to load config.yaml from the repo. Falls back to DEFAULT_CONFIG. */
export async function loadConfig(source: SourceConfig, env?: EngineEnv, cache?: CacheStore): Promise<KBConfig> {
  try {
    const raw = await fetchFile(source, source.path
      ? `${source.path}/config.yaml`
      : 'content/config.yaml',
      env,
      cache,
    );
    const parsed = yaml.parse(raw) as Partial<KBConfig>;
    return { ...DEFAULT_CONFIG, ...parsed, source };
  } catch {
    return { ...DEFAULT_CONFIG, source };
  }
}
