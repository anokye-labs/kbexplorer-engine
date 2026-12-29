import { describe, expect, it, vi } from 'vitest';
import * as parser from '../../parser';
import { createCachedReader, inspectListedMarkdown } from '../inspect-markdown';

describe('inspectListedMarkdown', () => {
  it('can reuse collection reads while leaving later scan misses uncached', async () => {
    const read = vi.fn(async (path: string) => `# ${path}`);
    const reader = createCachedReader(read);

    await expect(reader('docs/collected.md')).resolves.toBe('# docs/collected.md');
    reader.setCachingEnabled(false);
    await expect(reader('docs/collected.md')).resolves.toBe('# docs/collected.md');
    await reader('docs/scanned.md');
    await reader('docs/scanned.md');

    expect(read).toHaveBeenCalledTimes(3);
  });

  it('classifies each read as it completes instead of retaining the entire result set', async () => {
    let finishSecond!: (content: string | null) => void;
    const second = new Promise<string | null>(resolve => {
      finishSecond = resolve;
    });
    const classify = vi.spyOn(parser, 'isDocumentWithheld').mockReturnValue(false);
    const inspection = inspectListedMarkdown([
      { path: 'docs/first.md', type: 'blob' },
      { path: 'docs/second.md', type: 'blob' },
    ], path => path.endsWith('first.md') ? Promise.resolve('# First') : second);

    await vi.waitFor(() => expect(classify).toHaveBeenCalledOnce());
    expect(classify).toHaveBeenCalledWith('docs/first.md', '# First');
    finishSecond(null);
    await expect(inspection).resolves.toEqual({
      withheldPaths: [],
      unavailablePaths: ['docs/second.md'],
    });
  });
});
