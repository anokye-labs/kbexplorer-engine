/**
 * Access render-gate (#445, spec item 4) over core's access exclusion contract.
 *
 * The engine applies core's default-safe policy unchanged, so the graph and the
 * search index withhold the same documents: `confidential`, `restricted`,
 * `unknown`, `private` visibility, and any label core doesn't recognize. A
 * custom label such as `top-secret` can't be ranked, so it is treated as
 * restricted, and so is a typo such as `resticted` (#66).
 */
import {
  coerceAccessLabel,
  isExcludedByDefault,
  normalizeAccessLabel,
  type KBAccessLabel,
  type KBNode,
} from '@anokye-labs/kbexplorer-core';

export {
  DEFAULT_ACCESS_EXCLUSION,
  resolveAccessExclusion,
  coerceAccessLabel,
  normalizeAccessLabel,
  isExcludedByDefault,
} from '@anokye-labs/kbexplorer-core';

/** Nothing was written: absent, blank, or a list or map with only blank values. */
function isBlank(value: unknown, ancestors = new WeakSet<object>): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (typeof value !== 'object') return false;
  if (ancestors.has(value)) return false;

  ancestors.add(value);
  for (const child of Object.values(value)) {
    if (!isBlank(child, ancestors)) {
      ancestors.delete(value);
      return false;
    }
  }
  ancestors.delete(value);
  return true;
}

/**
 * Read an authored `access` value, failing closed: `undefined` only when nothing
 * was written, and `unknown` (withheld) when something was but can't be read.
 *
 * Core 0.6.0 returns `undefined` for both; the fallback keeps a wholly
 * unreadable label from publishing its resource whichever core is installed
 * (anokye-labs/kbexplorer-core#101).
 */
export function readAccessLabel(value: unknown): KBAccessLabel | undefined {
  if (isBlank(value)) return undefined;
  return coerceAccessLabel(value) ?? { classification: 'unknown' };
}

/** True when an access label withholds its resource from the graph and manifest. */
export function isLabelWithheld(label: KBAccessLabel | undefined): boolean {
  return isExcludedByDefault(label);
}

/**
 * True when a node's access label marks it sensitive enough to withhold from
 * render + search. Absent label → `false` (public, unchanged).
 */
export function isAccessWithheld(node: Pick<KBNode, 'access'>): boolean {
  return isLabelWithheld(readAccessLabel(node.access));
}

const RECOGNIZED_CLASSIFICATIONS = new Set(['public', 'internal', 'confidential', 'restricted', 'unknown']);
const RECOGNIZED_VISIBILITIES = new Set(['public', 'internal', 'private']);

/**
 * True when a label is withheld because it isn't recognized, rather than because
 * its author chose a known restricted level. Worth a warning: it may be a typo.
 */
export function isLabelUnrecognized(value: unknown): boolean {
  const label = readAccessLabel(value);
  if (!label) return false;
  if (label.classification === 'unknown' && !coerceAccessLabel(value)) return true;
  const known = (token: string | undefined, set: Set<string>) =>
    token === undefined || set.has(token.trim().toLowerCase());
  return !known(label.classification, RECOGNIZED_CLASSIFICATIONS) || !known(label.visibility, RECOGNIZED_VISIBILITIES);
}

/** Drop withheld nodes from a node list (identity when nothing is labeled). */
export function filterAccessWithheld(nodes: KBNode[]): KBNode[] {
  const kept = nodes.filter(n => !isAccessWithheld(n));
  return kept.length === nodes.length ? nodes : kept;
}

/**
 * Defensively parse an authored-frontmatter `access` value into a
 * {@link KBAccessLabel}. Frontmatter is untrusted: only well-typed
 * `classification` / `visibility` strings and string `labels` survive.
 * Returns `undefined` when nothing usable is present.
 *
 * This only sanitizes. It can't tell an absent label from an unreadable one, so
 * don't gate on it; use {@link readAccessLabel}.
 */
export function parseAccessLabel(value: unknown): KBAccessLabel | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const label = normalizeAccessLabel(value);
  if (!label) return undefined;

  const sanitized: KBAccessLabel = {};
  if (typeof label.classification === 'string' && label.classification.trim()) {
    sanitized.classification = label.classification.trim();
  }
  if (typeof label.visibility === 'string' && label.visibility.trim()) {
    sanitized.visibility = label.visibility.trim();
  }
  if (Array.isArray(label.labels)) {
    const labels = label.labels.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
    if (labels.length > 0) sanitized.labels = labels;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}
