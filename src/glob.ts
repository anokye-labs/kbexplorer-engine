/**
 * Convert a simple glob pattern to a RegExp for matching file paths.
 *
 * A folder wildcard also matches part of a name by default, so `docs/**\/a.md`
 * matches `docs/extra-a.md`. With `wholeFolders` it matches only complete
 * folders, or none, and wildcards match any character a file name can hold.
 */
export function globToRegex(pattern: string, { wholeFolders = false } = {}): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (wholeFolders && pattern.startsWith('**/', i) && (i === 0 || pattern[i - 1] === '/')) {
      re += '(?:[^/]+/)*';
      i += 2;
    } else if (c === '*' && pattern[i + 1] === '*') {
      re += '.*';
      i += 1;
      if (!wholeFolders && pattern[i + 1] === '/') i += 1;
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
  return new RegExp(`^${re}$`, wholeFolders ? 'su' : '');
}
