import { isLabelWithheld } from './access';
import { isMarkdownDocument, readDocumentAccessLabel } from './parser';
import type { ContentModelSource } from './content-model';
import { readContentModelConventions } from './content-model/schema-reader';
import yaml from 'yaml';

export interface WithheldPathOptions {
  toPhysical?: (path: string) => string;
  toLogical?: (path: string) => string;
}

/** Normalize equivalent repository-relative POSIX spellings without resolving above the root. */
export function normalizeRepoPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else parts.push(part);
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

export function collectWithheldPaths(data: {
  authoredContent: Record<string, string>;
  nodemapRaw?: string | null;
  nodemapFiles?: Record<string, string>;
  structuralFiles: Record<string, string>;
  readme: string | null;
  contentModel: ContentModelSource | null;
  unavailableNodemapPaths?: string[];
  withheldPaths?: string[];
  themeFilePath?: string;
  themeFileRaw?: string | null;
}, options: WithheldPathOptions = {}): Set<string> {
  const aliases = (path: string): string[] => {
    const normalized = normalizeRepoPath(path);
    const aliases = new Set([normalized]);
    if (options.toLogical) aliases.add(normalizeRepoPath(options.toLogical(normalized)));
    if (options.toPhysical) aliases.add(normalizeRepoPath(options.toPhysical(normalized)));
    if (options.toLogical && options.toPhysical) {
      const logical = normalizeRepoPath(options.toLogical(normalized));
      aliases.add(normalizeRepoPath(options.toPhysical(logical)));
    }
    return [...aliases];
  };
  const withheld = new Set<string>();
  for (const path of [...(data.unavailableNodemapPaths ?? []), ...(data.withheldPaths ?? [])]) {
    for (const alias of aliases(path)) withheld.add(alias);
  }

  const mergePaths = new Set<string>();
  if (data.nodemapRaw) {
    try {
      const map = yaml.parse(data.nodemapRaw) as {
        nodes?: Array<{ file?: unknown; files?: unknown } | null>;
      } | null;
      for (const entry of map?.nodes ?? []) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.file) continue;
        if (!Array.isArray(entry.files)) continue;
        for (const path of entry.files) {
          if (typeof path !== 'string') continue;
          for (const alias of aliases(path)) mergePaths.add(alias);
        }
      }
    } catch {
      // An unreadable nodemap cannot establish merge-aware paths.
    }
  }
  const inspectedContent = new Map<string, Set<string>>();
  const addWithheldFiles = (
    files: Record<string, string> | undefined,
    prefix = '',
    isMarkdownInput = isMarkdownDocument,
  ) => {
    if (!files || typeof files !== 'object' || Array.isArray(files)) return;
    for (const [path, raw] of Object.entries(files)) {
      const fullPath = normalizeRepoPath(prefix ? `${prefix}/${path}` : path);
      if (!isMarkdownInput(fullPath)) continue;
      const canonicalAliases = aliases(fullPath);
      let pathContent = inspectedContent.get(fullPath);
      if (!pathContent) {
        pathContent = new Set();
        inspectedContent.set(fullPath, pathContent);
      }
      if (pathContent.has(raw)) continue;
      pathContent.add(raw);
      if (isLabelWithheld(readDocumentAccessLabel(fullPath, raw))) {
        for (const alias of canonicalAliases) withheld.add(alias);
      }
    }
  };

  // AuthoredProvider parses every authoredContent entry as Markdown, regardless
  // of its extension, so its access labels must also be inventoried unconditionally.
  addWithheldFiles(data.authoredContent, '', () => true);
  addWithheldFiles(data.nodemapFiles, '', path =>
    isMarkdownDocument(path) || aliases(path).some(alias => mergePaths.has(alias)));
  addWithheldFiles(data.structuralFiles, '', path =>
    isMarkdownDocument(path) || isMarkdownDocument(options.toLogical?.(path) ?? path));
  if (data.readme !== null) addWithheldFiles({ 'README.md': data.readme });
  if (data.themeFilePath && typeof data.themeFileRaw === 'string') {
    addWithheldFiles({ [data.themeFilePath]: data.themeFileRaw });
  }
  if (data.contentModel && typeof data.contentModel.root === 'string' &&
      data.contentModel.files && typeof data.contentModel.files === 'object' &&
      !Array.isArray(data.contentModel.files)) {
    const source = data.contentModel;
    const companionPaths = new Set<string>();
    for (const { companionExt } of Object.values(readContentModelConventions(source).kinds)) {
      if (!companionExt) continue;
      for (const path of [...Object.keys(source.files), ...(source.listedYamlPaths ?? [])]) {
        const companion = path.replace(/\.ya?ml$/i, companionExt);
        if (companion !== path) companionPaths.add(normalizeRepoPath(`${source.root}/${companion}`));
      }
    }
    addWithheldFiles(source.files, source.root, path =>
      isMarkdownDocument(path) || companionPaths.has(path));
  }
  return withheld;
}

export function isWithheldPath(path: string, withheld: ReadonlySet<string>): boolean {
  return withheld.has(normalizeRepoPath(path));
}

export function omitWithheldContentModel(
  source: ContentModelSource | null,
  withheld: ReadonlySet<string>,
): ContentModelSource | null {
  if (!source || !source.files || typeof source.files !== 'object') return source;
  const files = Object.fromEntries(
    Object.entries(source.files).filter(([path]) =>
      !isWithheldPath(`${source.root}/${path}`, withheld)),
  );
  return Object.keys(files).length === Object.keys(source.files).length
    ? source
    : { ...source, files };
}
