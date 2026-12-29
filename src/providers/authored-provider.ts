/**
 * Authored Provider — wraps authored-content parsing (markdown files + nodemap)
 * into a GraphProvider so the engine can orchestrate it alongside other providers.
 */
import type { GraphProvider, ProviderResult } from '../providers';
import type { KBConfig, KBNode } from '@anokye-labs/kbexplorer-core';
import { isDocumentWithheld, parseMarkdownFile } from '../parser';
import { loadNodeMap } from '../nodemap';
import { assignIdentity } from '../identity';
import { isRichAuthoredMarkdown } from './rich-markdown/detect';
import { collectWithheldPaths, normalizeRepoPath, isWithheldPath } from '../withheld';

export class AuthoredProvider implements GraphProvider {
  id = 'authored';
  name = 'Authored Content';
  dependencies: string[] = [];

  private authoredContent: Record<string, string>;
  private nodemapRaw?: string | null | undefined;
  private nodemapFiles?: Record<string, string> | undefined;
  private nodemapDirs?: Record<string, Array<{ path: string; type: 'blob' | 'tree'; size?: number }>> | undefined;
  private listFiles?: ((pattern: string) => Promise<string[]>) | undefined;

  constructor(
    authoredContent: Record<string, string>,
    nodemapRaw?: string | null,
    nodemapFiles?: Record<string, string>,
    nodemapDirs?: Record<string, Array<{ path: string; type: 'blob' | 'tree'; size?: number }>>,
    listFiles?: (pattern: string) => Promise<string[]>,
    private readonly displayPath?: (path: string) => string,
    private readonly toPhysicalPath?: (path: string) => string,
    private readonly logicalFiles?: ReadonlySet<string>,
    private readonly knownWithheldPaths?: ReadonlySet<string>,
  ) {
    this.authoredContent = authoredContent;
    this.nodemapRaw = nodemapRaw;
    this.nodemapFiles = nodemapFiles;
    this.nodemapDirs = nodemapDirs;
    this.listFiles = listFiles;
  }

  async resolve(_config: KBConfig, _existingNodes: KBNode[]): Promise<ProviderResult> {
    const nodes: KBNode[] = [];

    // 1. Parse each authored content markdown file
    for (const [path, raw] of Object.entries(this.authoredContent)) {
      // Docs opting into rich-Markdown (`display: rich-markdown`) are owned by
      // AuthoredRichMarkdownProvider; skip them here so a doc is never emitted
      // twice (this provider keeps the plain prose / `urn:content:` path).
      if (isRichAuthoredMarkdown(raw)) continue;
      try {
        const node = parseMarkdownFile(path, raw, this.displayPath, this.logicalFiles);
        node.provider = 'authored';
        // parseMarkdownFile already sets identity via assignIdentity,
        // but ensure the urn:content: prefix is present
        if (!node.identity) {
          node.identity = `urn:content:${node.id}`;
        }
        nodes.push(node);
      } catch {
        console.warn(`[AuthoredProvider] Failed to parse ${path}, skipping`);
      }
    }

    // 2. Process nodemap entries if present
    if (this.nodemapRaw) {
      // Nodemap nodes carry no access label, so a withheld file must not be
      // readable here or its text would bypass the access gate.
      const withheld = collectWithheldPaths({
        authoredContent: this.authoredContent,
        nodemapRaw: this.nodemapRaw,
        structuralFiles: {},
        readme: null,
        contentModel: null,
        ...(this.nodemapFiles !== undefined ? { nodemapFiles: this.nodemapFiles } : {}),
      }, {
        ...(this.toPhysicalPath ? { toPhysical: this.toPhysicalPath } : {}),
        ...(this.displayPath ? { toLogical: this.displayPath } : {}),
      });
      for (const path of this.knownWithheldPaths ?? []) withheld.add(normalizeRepoPath(path));
      const filesByCanonicalPath = new Map(
        Object.entries(this.nodemapFiles ?? {}).map(([path, raw]) => [normalizeRepoPath(path), raw]),
      );
      const readFile = async (path: string): Promise<string | null> => {
        const canonicalPath = normalizeRepoPath(path);
        const raw = this.nodemapFiles?.[path] ?? filesByCanonicalPath.get(canonicalPath);
        return raw === undefined || isWithheldPath(canonicalPath, withheld) || isDocumentWithheld(path, raw)
          ? null
          : raw;
      };

      const listDirectory = this.nodemapDirs
        ? async (dir: string) => {
          const canonicalDir = normalizeRepoPath(dir);
          const key = Object.keys(this.nodemapDirs!).find(path => normalizeRepoPath(path) === canonicalDir);
          return (key === undefined ? [] : this.nodemapDirs![key] ?? [])
            .filter(item => !isWithheldPath(item.path, withheld));
        }
        : undefined;

      const nodemapNodes = await loadNodeMap(
        this.nodemapRaw,
        readFile,
        this.listFiles,
        listDirectory,
        this.displayPath,
        this.displayPath,
        this.toPhysicalPath,
      );

      for (const node of nodemapNodes) {
        node.provider = 'authored';
        // For nodemap nodes with a file source, use urn:file: identity
        if (!node.identity) {
          node.identity = assignIdentity(node) ?? `urn:content:${node.id}`;
        }
        nodes.push(node);
      }
    }

    return { nodes, edges: [] };
  }
}
