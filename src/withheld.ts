import { isLabelWithheld } from './access';
import { isDocumentWithheld, readDocumentAccessLabel } from './parser';
import type { ContentModelSource } from './content-model';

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
  nodemapFiles?: Record<string, string>;
  structuralFiles: Record<string, string>;
  readme: string | null;
  contentModel: ContentModelSource | null;
  unavailableNodemapPaths?: string[];
  withheldPaths?: string[];
  themeFilePath?: string;
  themeFileRaw?: string | null;
}): Set<string> {
  const withheld = new Set(
    [...(data.unavailableNodemapPaths ?? []), ...(data.withheldPaths ?? [])].map(normalizeRepoPath),
  );
  const inspectedContent = new Map<string, Set<string>>();
  const addWithheldFiles = (
    files: Record<string, string> | undefined,
    prefix = '',
    isWithheldDocument = isDocumentWithheld,
  ) => {
    if (!files || typeof files !== 'object' || Array.isArray(files)) return;
    for (const [path, raw] of Object.entries(files)) {
      const fullPath = normalizeRepoPath(prefix ? `${prefix}/${path}` : path);
      let pathContent = inspectedContent.get(fullPath);
      if (!pathContent) {
        pathContent = new Set();
        inspectedContent.set(fullPath, pathContent);
      }
      if (pathContent.has(raw)) continue;
      pathContent.add(raw);
      if (isWithheldDocument(fullPath, raw)) withheld.add(fullPath);
    }
  };

  // AuthoredProvider parses every authoredContent entry as Markdown, regardless
  // of its extension, so its access labels must also be inventoried unconditionally.
  addWithheldFiles(data.authoredContent, '', (path, raw) =>
    isLabelWithheld(readDocumentAccessLabel(path, raw)));
  addWithheldFiles(data.nodemapFiles ?? {});
  addWithheldFiles(data.structuralFiles);
  if (data.readme !== null) addWithheldFiles({ 'README.md': data.readme });
  if (data.themeFilePath && typeof data.themeFileRaw === 'string') {
    addWithheldFiles({ [data.themeFilePath]: data.themeFileRaw });
  }
  if (data.contentModel && typeof data.contentModel.root === 'string') {
    addWithheldFiles(data.contentModel.files, data.contentModel.root);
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
