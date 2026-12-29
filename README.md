# @anokye-labs/kbexplorer-engine

The runtime-agnostic engine for kbexplorer: it turns a knowledge-base source
(a manifest, the GitHub API, or a local directory) into a computed `KBGraph`,
and provides a small scriptable query API over that graph. Use the dedicated
`./browser` entry for browser bundles; the root and `./sources` entries also
expose Node-specific functionality.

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

### Browser loading

Import only the dedicated browser entry when bundling for a browser:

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

The browser entry bundles the rich-Markdown browser shims and excludes
Node-only adapters and plugin path resolution. External provider module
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

## Recipes

Runnable examples of the scriptable API against an in-repo fixture live in
[`docs/recipes.md`](./docs/recipes.md). CI builds the package and runs all eight
scripts on every pull request.

## Architecture

The [system internals guide](./docs/system-internals.md) describes the source,
provider, graph, manifest, and store pipelines and their consumer boundaries.
