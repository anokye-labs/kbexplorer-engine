# @anokye-labs/kbexplorer-engine

The runtime-agnostic engine for kbexplorer: it turns a knowledge-base source
(a manifest, the GitHub API, or a local directory) into a computed `KBGraph`,
and provides a small scriptable query API over that graph. The root entry is
portable across Node and browser-like environments. Node-specific adapters
such as `FileSystemSource` live behind the `./sources` entry.

## Develop

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Package shape

- `.` — the engine core: graph building (`buildGraph`), the unified loader
  (`loadKnowledgeBase`), the query helpers, providers, parsing, identity, and
  supporting types.
- `./browser` — browser-safe GitHub source and loader, `DEFAULT_CONFIG`, and
  their associated types.
- `./sources` — source adapters (`ManifestSource`, `GitHubApiSource`,
  `FileSystemSource`) and the `RepoSource` / `RepoData` contracts.
- `./store` — the optional sqlite-backed graph store entry point.

## Loading a knowledge base

`loadKnowledgeBase` has two call shapes, distinguished by the first argument:

```ts
import { loadKnowledgeBase } from '@anokye-labs/kbexplorer-engine';
import { GitHubApiSource, FileSystemSource } from '@anokye-labs/kbexplorer-engine/sources';

// Config-first (scripting): returns a bare KBGraph.
// With no `source`, a GitHubApiSource is built from config.source.
const graph = await loadKnowledgeBase(config);
const localGraph = await loadKnowledgeBase(config, { source: new FileSystemSource('./my-kb') });

// Positional (advanced): returns { graph, config }. This is the SHA-pinned
// contract consumed by kbexplorer-template — it is unchanged.
const { graph: g, config: c } = await loadKnowledgeBase(new GitHubApiSource(config.source), config);
```

The two forms differ only in ergonomics and return shape; the positional form
is fully preserved.

### Workspace-nested file relationships

File IDs and identities always use real repository-relative paths (for example
`file-packages/template-atlas/src/App.tsx` and
`urn:file:packages/template-atlas/src/App.tsx`). Plain authored Markdown prose
and inline-code references retain the full workspace prefix rather than
extracting only `src/App.tsx`. Root-level references continue to work; stale
root paths are **not** automatically redirected to a workspace or resolved by
basename. Documents opting into `display: rich-markdown` use a separate
provider and do not get this inferred path-reference behavior.

Directory grouping defaults to the existing two-level behavior. To retain the
equivalent `src/`, `src/components/`, `public/`, and `public/assets/` groups
after relocation beneath `packages/template-atlas/`, opt into four levels:

```ts
const options = { fileTree: { maxDirectoryDepth: 4 } };
const { graph } = await loadKnowledgeBase(source, config, undefined, options);
// Config-first equivalent:
const g = await loadKnowledgeBase(config, { source, ...options });
```

`maxDirectoryDepth` must be a positive safe integer. Deeper grouping emits real
ancestor directories and immediate-parent containment; files deeper than the
limit attach to the deepest emitted group. It is also available through
`registerProviders(registry, data, options)`,
`new FilesProvider(tree, repo, excludePaths, options.fileTree)`, and
`treeToNodes(tree, repo, excludePaths, options.fileTree)`. Existing calls need no
migration. SQLite provider caches include the grouping option and use derivation
version `template-graph-derivation-v8` to invalidate pre-fix results.

#### Keeping default grouping for a relocated project

`maxDirectoryDepth` changes grouping for the whole repository. If a project
moved from the repository root into a subdirectory, declare that directory as a
grouping root instead:

```ts
const options = { fileTree: { groupingRoots: ['packages/template-atlas'] } };
const { graph } = await loadKnowledgeBase(source, config, undefined, options);
```

Below a grouping root, directory depth is counted from that root, so
`packages/template-atlas/src/components/` is grouped the way `src/components/`
was, and its first-level directories keep the `parent` node type. Node IDs,
identities and paths stay repository-relative. The root and its
ancestors are emitted as directory nodes so the relocated tree stays connected
to `repo-root`; this can also give sibling directories (for example other
`packages/*`) a real parent where they previously had none. Other grouping is
unchanged. When roots nest, the longest match wins. Entries are exact
repository-relative directories with `/` separators, without leading or
trailing slashes or dot segments; anything else throws `RangeError`. The option
combines with `maxDirectoryDepth` and is part of the SQLite cache key.

Relocation still changes some things this option does not hide: the moved
top-level directories and files are now contained by the grouping root instead
of `repo-root`, and prose that mentions an old path (such as `src/engine/` in a
README or issue) no longer links to the moved directory until the text is
updated.

**Template integration / release history (#63):** PR #64 restored the graph
relationships. At the time this note was written, Engine `0.2.1` was proposed
in release PR #69 and had not yet been published. The release path was to merge
that PR, tag `v0.2.1`, and stage the package through the npm workflow; a
maintainer must approve the staged package with npm 2FA before it is public.
This paragraph records that coordination plan, not the current publication
state. Template PR
[620](https://github.com/anokye-labs/kbexplorer-template/pull/620) tracks
consuming the release by updating its Engine dependency and lockfile (or
replacing its Engine SHA pin after publication), enabling the option in each
graph-loading adapter, updating authored references and explicit connection
targets to actual relocated paths, and regenerating its host manifest/content
from the repository root. Do not fabricate old `src/` or `public/` tree entries
or copy Engine extraction logic.

The focused Engine fixtures independently reproduce the two-level directory
loss and suffix-only reference extraction, then assert four authored-to-file
reference edges and containment for equivalent root/workspace layouts. They
do not establish the reported Template totals of 16 directories / 22 references.
At Template commit
[`2197f6a`](https://github.com/anokye-labs/kbexplorer-template/tree/2197f6a844d72b583f3a53da9d75d2b9a28850be/content),
all 68 root `content/*.md` files use the plain authored provider; none opts into
rich-Markdown. Recheck this assumption if Template's content changes.
Template must independently compare base and migrated graphs with matching
augmentation settings, normalize only the known relocation when comparing
paths, and inspect directory nodes, containment, and authored-reference edges
(not just total counts). Then rerun graph validation, build, unit/E2E and the
full same-input visual comparison required by
[556](https://github.com/anokye-labs/kbexplorer-template/issues/556). Engine tests
alone do **not** demonstrate behavioral or visual parity of the Template site.

### Relocated projects

`pathMappings` keeps graph identity stable when a project moves inside its
repository. Each entry maps a physical file or directory prefix to the logical
path the graph should know it by:

```ts
const pathMappings = [
  { from: 'packages/app/src', to: 'src' },
  { from: 'packages/app/canvas.html', to: 'canvas.html' },
];
const graph = await loadKnowledgeBase(config, { source, pathMappings });
```

The positional form takes it in the fourth (`options`) argument. Omitting it, or
passing `[]`, changes nothing.

- Ids, titles, directory containment, `urn:file:` identities and file
  references use logical paths. Authored references in either spelling resolve
  to the same node.
- `source.path`, `source.ref` and `sourceFile.path` stay physical, so reading
  and editing use real files. Authored text is not rewritten.
- `FileSystemSource` matches authored Markdown against `contentPath` using
  either the physical or logical path, including in root-scan mode.
- Parent-relative Markdown links and path mentions first resolve from the
  logical document path; if that does not identify a file, an existing target
  relative to the physical document path is used. Structural files
  relocated under `.github/` are discovered using their logical paths.
- Nodemap `glob` and `exclude` patterns match either spelling. `imports`
  connections resolve from the logical file location first, then the physical one.
- `toLogicalPath(path, pathMappings)` returns the logical path; prefix it with
  `file-` when looking up a file node id.
- File-tree entry order is preserved as supplied by the source.
- The longest matching `from` wins. Entries are relative paths without `.` or
  `..` segments, `from` and `to` values are unique, and no `from` may contain or
  sit inside any `to`; otherwise loading throws a `RangeError`.
- Loading throws if two files map to one logical path, or a file maps onto a
  directory. Keep build output that copies a logical file under a mapped prefix
  out of the scanned tree; `.gitignore` is not consulted by `FileSystemSource`.

For a generated manifest whose tree includes the manifest file itself, opt in
to excluding that exact physical file from the manifest's file tree:

```ts
const source = new ManifestSource(manifest, config, {
  excludeTreeFiles: ['src/generated/repo-manifest.json'],
});
```

Only listed blobs and their newly empty ancestor directories are removed from
the tree before mapping. Other manifest data is unchanged, and collisions
among remaining paths still fail. The original manifest is not modified.

### Browser loading

For GitHub loading, import the dedicated browser entry when bundling for a browser:

```ts
import {
  DEFAULT_CONFIG, GitHubApiSource, loadKnowledgeBase,
  type EngineEnv, type ResolutionPreset,
} from '@anokye-labs/kbexplorer-engine/browser';

const config = {
  ...DEFAULT_CONFIG,
  source: { owner: 'my-org', repo: 'my-kb', branch: 'main', path: 'content' },
};
const env: EngineEnv = { VITE_GH_API_BASE: 'http://localhost:3000' }; // GitHub API-compatible twin
const preset: ResolutionPreset = 'standard'; // also 'summary' or 'full'
const source = new GitHubApiSource(config.source, preset, env);
const { graph } = await loadKnowledgeBase(source, config, env);

// Alternatively, the default 'standard' source receives options.env too.
const defaultGraph = await loadKnowledgeBase(config, { env });
```

Omit `VITE_GH_API_BASE` to use `https://api.github.com`. The positional form
accepts `env` separately for engine settings such as the graph store; pass it
to the source constructor as well for GitHub requests. Do not embed private
tokens in browser bundles. A twin used by a browser must allow the application's
origin via CORS.

The root entry also supports browser bundlers that honor the package's
`browser` export condition. Both browser builds bundle the rich-Markdown
browser shims and exclude Node-only adapters and plugin path resolution. External provider module
`importBaseUrl` values must be absolute URLs in browsers (relative filesystem
paths remain supported by the Node entry); imported modules must be available
to the browser. SQLite persistence still requires IndexedDB and a reachable
sql.js WASM file, configurable with `graphStore.locateFile`.

Template workspaces currently reject all Engine subpaths. After an Engine
release containing this entrypoint is published, update the template's Engine
minimum version and lockfile to that release, and allow exactly
`@anokye-labs/kbexplorer-engine/browser` in its boundary policy. Do not
generally allow Engine subpaths or `./sources`. Version 0.1.1 does not contain
this entrypoint.

## Query API

Pure, runtime-agnostic helpers over a computed `KBGraph`:

```ts
import {
  getNode, findNodes, neighbors, related, subgraph, shortestPath,
} from '@anokye-labs/kbexplorer-engine';

getNode(graph, 'home');                         // KBNode | undefined
findNodes(graph, n => n.cluster === 'engine');  // KBNode[]
neighbors(graph, 'home', { direction: 'out' }); // KBNode[]
related(graph, 'home');                          // KBNode[] (precomputed index)
subgraph(graph, 'home', { radius: 2 });          // KBGraph neighborhood
shortestPath(graph, 'home', 'loader');           // string[] | null
```

## Sources

- `ManifestSource(manifest, config)` — a frozen, pre-built snapshot.
- `GitHubApiSource(sourceConfig)` — the live GitHub API.
- `FileSystemSource(rootDir, options?)` — **Node-only** adapter that walks a
  local directory into the same `RepoData` bundle a manifest yields (authored
  `content/`, `.github` structural files, `content-model/`, README).

`FileSystemSource` can use a pinned file tree instead of walking the directory:

```ts
const source = new FileSystemSource('./my-kb', {
  tree: [
    { path: 'content', type: 'tree' },
    { path: 'content/intro.md', type: 'blob' },
  ],
});
```

Paths are repo-relative and use `/`; include directory entries explicitly.
The supplied tree controls ingestion, file resources, and nodemap glob
expansion, even with `includeFileTree: false`. It is used in the supplied order
without applying `ignore`. Reads still use disk by default, including optional
nodemap, config and theme files outside the tree, and nodemap directory entries
are listed from disk. To pin those too, provide `readFile(path)` (returning a
string or `null`) and `listDir(dir)` (returning immediate repo-relative
`{ path, type, size? }` entries). These callbacks replace disk access for their
respective operations; a missing required tree file rejects loading. Optional
reads treat errors as missing, while directory-listing errors propagate. The
source caches the first result.

### Manifest content origins

`RepoData` and `RepoManifest` optionally carry
`contentOrigins: Record<string, 'local' | 'snapshot'>` (the `ContentOrigin`
type is exported from `./sources`). Keys are normalized **physical** paths
relative to the repository root, using `/` with no leading slash or `.`/`..`
segments. They include authored Markdown and `README.md`; root-scan Markdown
such as `guide.md` is not implicitly under `content/`. Path mappings never
transform these keys.

```json
{
  "contentOrigins": {
    "content/guide.md": "local",
    "README.md": "local",
    "notes/archive.md": "snapshot"
  }
}
```

`local` records native host-filesystem acquisition at generation time.
`snapshot` records content whose availability does not depend on a current
host file. A missing map or entry means **unknown**, not either origin and
not a privacy-safety guarantee. Default `FileSystemSource` reads mark acquired
Markdown and README as `local`, even with a pinned or hidden tree. Providing
`readFile` omits the map: custom/injected reads cannot establish native host
acquisition. A custom `RepoSource` may explicitly supply origins when known.
`GitHubApiSource` marks acquired content and README as `snapshot`.

`buildManifest` serializes the supplied map without inferring missing entries;
`ManifestSource` preserves it on read, including entries for paths no longer
on disk. Hybrid `augmentFrom` retains only the primary content's origins.
This is acquisition metadata, not graph provenance or a media authorization API.

A portable manifest's `local` entry **does not bind it to the consumer's
current host root**: manifests can be copied to another checkout or machine.
Consumers must establish that authority independently and explicitly; an
unbound `local` entry must be treated as unknown for missing-file policy.
With that binding, a missing local-authoritative guide cannot legitimize
its referenced image, including on cold start or restart after deletion.
An intentionally snapshot-only guide can still legitimize its image.
References must be unioned across eligible public documents (another public
document can legitimize a shared image); `public/` remains independently public.
Engine itself does not implement these consumer serving decisions.

Deployment requires a released Engine with this contract, upgraded producers
and consumers, and regenerated manifests. Legacy/unknown origins require an
explicit migration or operator policy; never infer authority from source id,
tree, authored content, config, or current file existence. This metadata adds
no user-facing setting or implicit current-root authority binding.

## Recipes

Runnable examples of the scriptable API against an in-repo fixture live in
[`docs/recipes.md`](./docs/recipes.md). CI builds the package and runs all eight
scripts on every pull request.

## Architecture

The [system internals guide](./docs/system-internals.md) describes the source,
provider, graph, manifest, and store pipelines and their consumer boundaries.
