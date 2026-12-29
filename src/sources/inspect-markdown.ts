/**
 * Read Markdown that a source lists but does not otherwise load, so that its
 * access label is checked before its path appears in any listing.
 */
import { isDocumentWithheld, isMarkdownDocument } from '../parser';
import { normalizeRepoPath } from '../withheld';

const READ_CONCURRENCY = 8;

export type ReadFile = (path: string) => Promise<string | null>;

/** `Promise.all(items.map(run))`, with a bound on how many run at once. */
export async function mapBounded<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, worker));
  return results;
}

/** Wrap `read` so that each path is read at most once, reusing content already held. */
export function createCachedReader(read: ReadFile, ...held: Array<Record<string, string>>): ReadFile {
  const cache = new Map<string, Promise<string | null>>();
  for (const files of held) {
    for (const [path, content] of Object.entries(files)) {
      cache.set(normalizeRepoPath(path), Promise.resolve(content));
    }
  }
  return path => {
    const key = normalizeRepoPath(path);
    let content = cache.get(key);
    if (!content) {
      content = read(path);
      cache.set(key, content);
    }
    return content;
  };
}

/** Sort listed Markdown into the paths that are withheld and those that cannot be read. */
export async function inspectListedMarkdown(
  tree: ReadonlyArray<{ path: string; type: 'blob' | 'tree' }>,
  read: ReadFile,
): Promise<{ withheldPaths: string[]; unavailablePaths: string[] }> {
  const seen = new Set<string>();
  const paths = tree
    .filter(item => item.type === 'blob' && isMarkdownDocument(item.path))
    .map(item => item.path)
    .filter(path => {
      const canonicalPath = normalizeRepoPath(path);
      if (seen.has(canonicalPath)) return false;
      seen.add(canonicalPath);
      return true;
    });
  const contents = await mapBounded(paths, read);
  const withheldPaths: string[] = [];
  const unavailablePaths: string[] = [];
  paths.forEach((path, index) => {
    const content = contents[index]!;
    if (content === null) unavailablePaths.push(path);
    else if (isDocumentWithheld(path, content)) withheldPaths.push(path);
  });
  return { withheldPaths, unavailablePaths };
}

/** Say how many files were withheld only because they could not be read. */
export function warnUnreadableMarkdown(paths: readonly string[]): void {
  const uniquePaths = new Set(paths.map(normalizeRepoPath));
  if (uniquePaths.size === 0) return;
  const count = uniquePaths.size;
  console.warn(
    `[kbexplorer] Could not read ${count} Markdown file${count === 1 ? '' : 's'} to check access, so ${count === 1 ? 'it is' : 'they are'} withheld.`,
  );
}
