# @anokye-labs/kbexplorer-engine

The runtime-agnostic engine for kbexplorer: it turns a knowledge-base source
(a manifest, the GitHub API, or a local directory) into a computed `KBGraph`,
and provides a small scriptable query API over that graph. The core (`.`) entry
stays portable across Node and browser-like environments; Node-specific pieces
(like `FileSystemSource`) live behind the `./sources` subpath.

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

## Recipes

Runnable examples of the scriptable API against an in-repo fixture live in
[`docs/recipes.md`](./docs/recipes.md). CI builds the package and runs all eight
scripts on every pull request.

## Architecture

The [system internals guide](./docs/system-internals.md) describes the source,
provider, graph, manifest, and store pipelines and their consumer boundaries.
