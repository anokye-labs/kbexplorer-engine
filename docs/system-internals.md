# System internals

This guide describes the checked-in engine, not a deployment topology. The
engine turns repository data into a computed knowledge graph; applications
choose sources, configuration, presentation, persistence and policy. The
shared domain contracts come from `@anokye-labs/kbexplorer-core`. See the
[recipes](./recipes.md) for runnable usage and the
[content-model guide](../src/content-model/README.md) for schema details.

## Package and contract boundaries

[`package.json`](../package.json) and the entry barrels are authoritative:

| Import | Responsibilities and representative public symbols |
| --- | --- |
| `@anokye-labs/kbexplorer-engine` | [`src/index.ts`](../src/index.ts): `loadKnowledgeBase`, `registerProviders`, `ProviderRegistry`, `GraphProvider`, `ProviderResult`, built-in providers, `orchestrate*`, transforms, `buildGraph`, query helpers, parsers, identity, node types, `renderSafeMarkdown`, `buildManifest`, `validateGraph`, `assessGraph`, content-model and catalogue helpers. |
| `@anokye-labs/kbexplorer-engine/browser` | [`src/browser.ts`](../src/browser.ts): the browser-safe GitHub source, loader, defaults, and associated types. |
| `@anokye-labs/kbexplorer-engine/sources` | [`src/sources.ts`](../src/sources.ts): `RepoSource`, `RepoData`, `RepoManifest`, `ManifestSource`, `GitHubApiSource`, `FileSystemSource`, GitHub fetch functions, `CacheStore` and API errors. `buildManifest` is also exported here. |
| `@anokye-labs/kbexplorer-engine/store` | [`src/store.ts`](../src/store.ts): store configuration, `SQLiteGraphStore`, byte stores, `SqliteByteStore`, fingerprinting and `orchestrateWithProviderResultStore`. |

These are separate entry points, not separate npm packages. `tsup` builds ESM,
CJS and declarations for each ([Node configuration](../tsup.config.ts),
[browser configuration](../tsup.browser.config.ts)); Node
`>=22.12` is supported. Import shared domain types such as `KBConfig`,
`KBNode`, `KBEdge`, `KBGraph`, `Source`, `Resource` and `GraphStore` from
Core, not by assuming the engine re-exports them. The engine's
[`GraphProvider`](../src/providers.ts) is distinct from Core's provider
contract; the plugin loader adapts Core's `resolve(context)` to the engine's
`resolve(config, existingNodes)`. See [entrypoint tests](../tests/entrypoints.test.ts).

The root is intended for Node and browser-like hosts and does not implement a
UI. Browser bundlers must honor the package's `browser` export condition.
`FileSystemSource` uses Node filesystem APIs and is exposed only through
`./sources`. Optional plugin loading uses dynamic imports; Node accepts
filesystem paths as import bases, while browsers require absolute URLs. SQLite
persistence has runtime-specific requirements described below. A portable
import does not imply every optional feature works in every host. The
[boundary tests](../tests/boundary.test.ts) enforce selected UI and platform
restrictions, not a universal runtime compatibility proof.

## End-to-end data flow

```mermaid
flowchart TD
  F["FileSystemSource"] --> D["RepoData"]
  A["GitHubApiSource"] --> D
  M["ManifestSource"] --> D
  X["Custom RepoSource"] --> D
  D --> B["buildManifest"]
  B --> S["RepoManifest snapshot"]
  S --> M
  D --> R["registerProviders + external providers"]
  R --> P["Dependency-ordered provider nodes"]
  P --> T["README, issue-directory, issue-split transforms"]
  T --> C["extractClusters + buildGraph"]
  C --> G["KBGraph: nodes, edges, clusters, related"]
  G --> Q["Queries and consumer views"]
  P -. "optional prefix cache" .-> K["GraphStore / SQLite"]
  S --> V["validateGraph / assessGraph / catalogue helpers"]
```

In [`loadKnowledgeBase`](../src/loader.ts), the config-first overload returns
`KBGraph`; it uses `options.source` or lazily constructs a `GitHubApiSource`
from `config.source`. The positional overload `(source, config, env?, options?)`
returns `{ graph, config }`. Both call `source.getRepoData()`, register providers,
load configured external providers, then select normal or store-backed
orchestration. The supplied config is passed through; loading does not
automatically replace it with a source's resolved config. In particular,
`GitHubApiSource.resolveConfig()` is an explicit separate operation.

### Sources and snapshots

[`RepoSource`](../src/sources/repo-data.ts) extends Core's resource-oriented
`Source` and adds `getRepoData(): Promise<RepoData>`. Its normalized bundle
contains the repo tree, authored markdown and nodemap inputs, work records,
structural files, optional content-model data, README and a `listFiles`
function. These are acquisition inputs, not yet graph nodes. The resource
surface (`retrieve`, optional `get`, per-resource affordances and links) is
separate from the loader's bundle.

* [`FileSystemSource`](../src/sources/filesystem-source.ts) reads a local
  snapshot, memoized per instance. It collects content, structural files,
  nodemap data and content-model files; GitHub work data is empty.
  `includeFileTree: false` suppresses the exposed tree, not content ingestion.
* [`GitHubApiSource`](../src/sources/github-api-source.ts) fetches live data
  with `summary`, `standard` or `full` resolution, memoizing its fetch promise.
  After config, the list endpoints run concurrently with the tree and the files
  located through it; content, content-model, structural and nodemap file groups
  stay sequential with each other. Subtrees are filtered from the one recursive
  tree response, and re-requested only if that request failed.
  Its resource model distinguishes Git (`git://`) from GitHub (`github://`)
  resources and reports affordances per retrieval; these are descriptions of
  possible operations, not a guarantee that the engine performed a write.
* [`ManifestSource`](../src/sources/manifest-source.ts) adapts a read-only
  `RepoManifest` snapshot; filesystem and manifest resource surfaces expose
  read-only affordances.

[`buildManifest`](../src/sources/build-manifest.ts) calls the primary source
once and shapes its `RepoData` into serializable
[`RepoManifest`](../src/sources/repo-manifest.ts). The caller supplies raw
`configRaw` if desired; `generatedAt` defaults to the current time and can be
fixed for deterministic comparisons. `augmentFrom` reads a second source and
replaces issues, pull requests and commits, plus metadata, branches and
releases when the latter are present. PR `user` and `assignees` are not in the
manifest shape, so the round trip is not lossless. `listFiles` is reconstructed,
not serialized. The caller owns reading/writing snapshot files and resolving
configuration; `buildManifest` does not write a file.

## Providers, identity and assembly

[`registerProviders`](../src/loader.ts) conditionally registers
`FilesProvider` for a nonempty tree, `AuthoredProvider` for authored/nodemap
data, `AuthoredRichMarkdownProvider` for authored files and
`StructuralProvider` for structural files. `WorkProvider`, `PersonProvider`
and `ContentModelProvider` are registered regardless and handle their available
inputs. Files provide repository/tree nodes; authored providers interpret
Markdown and mappings; work and person providers derive GitHub activity and
people; structural ingestion interprets repository artifacts; content-model
ingestion builds schema-driven entities. Optional built-ins include
`WikipediaProvider` and `OrgChartProvider`.

[`ProviderRegistry`](../src/providers.ts) keys by provider id (registration
replaces an existing id) and visits declared dependencies before dependents.
Missing dependencies are skipped; this is ordering, not dependency validation
or a cycle diagnostic. Providers run sequentially and see previously collected
nodes. For example `PersonProvider` declares `work` and `content-model`;
`StructuralProvider` declares `work`.

Provider results contain `nodes` and `edges`, but the current
[`collectProviderNodes`](../src/orchestrator.ts) and store-backed orchestrator
collect **nodes only**. Relationships intended for the final graph must be
represented by node `connections` or parent references; returning only an
edge is insufficient. The registry does not merge nodes by identity.
[`assignIdentity`](../src/identity.ts) and related helpers establish canonical
identity separately from local graph `id`. Content-model nodes, for example,
use a schema-derived identity and a local graph id; rich Markdown is adapted
to the authored identity convention. Consult the respective providers when
implementing a new representation.

Configured external providers are loaded by
[`loadExternalProviders`](../src/plugin-loader.ts). It accepts relative module
or bare package specifiers, rejects absolute and scheme/URL specifiers, checks
the Core provider compatibility declaration and adapts compatible factories.
Failed or incompatible modules are warned about and skipped. The advertised
host capabilities include graph nodes and edges, but the context does not
provide a `sources` map; the final assembly limitation above still applies.
A node that arrives with `rawContent` but no `content` gets its `content` from
[`renderSafeMarkdown`](../src/safe-markdown.ts), so a provider can return plain
Markdown.

[`DEFAULT_TRANSFORMS`](../src/transforms.ts) run in order: synthesize README
content and connections; link issues to matching directories; split eligible
issues into section nodes. Transforms can mutate their input. `orchestrate`
is the lower-level path without those transforms; `orchestrateWithTransforms`
and the loader apply them before cluster extraction and graph construction.

[`buildGraph`](../src/graph.ts) filters access-withheld nodes, stamps each
node's layer, derives directed edges from connections and parent links,
deduplicates edges, adds inferred related edges for orphans when possible, and
computes up to 12 related nodes per node. A connection may
name its target by address, such as `kg://target`, or by an exact canonical
identity, such as `urn:content:target`. The engine, not the provider,
resolves it: first by node id, then by `identity`, then by the address without
its scheme and the authorities set in `config.identity`. A withheld node keeps
its id and identity: a connection to one is dropped rather than falling back to
another node, unless a visible node shares that identity. Missing connection
targets do not become edges; an address or `urn:` identity that names no node is logged with its
source, web and file URLs excepted. Cross-provider id collisions warn; nodes remain in the array
while the id lookup used for edge resolution is last-wins. Cluster extraction
precedes this filtering in the loader. Documents labeled confidential,
restricted, unknown or private are withheld; custom classifications are shown.
[`buildManifest`](../src/sources/build-manifest.ts)
applies the same rule and leaves withheld documents out of the manifest, unless
`includeWithheld` is set.

A site can also set access rules in `config.yaml`
([`site-access.ts`](../src/site-access.ts)):

```yaml
access:
  default: github
  rules:
    - what: [docs, releases]
      who: everyone
    - what: [issues, pull-requests, commits, branches]
      who: collaborators
    - path: content/internal/**
      who: collaborators
```

The last matching rule wins. `who` is `everyone`, `github` (whoever can open the
repository on GitHub, the default), `collaborators` or `nobody`. `what` takes
`docs` (authored content, the README and Markdown in the nodemap), `files`
(everything else in the tree, including `.github` and the content model),
`issues`, `pull-requests`, `commits`, `branches`, `releases` and `repository`.
A `path` rule without `what` covers docs and files. It can use `*`, `**` and `?`;
`**/` stands for any number of complete folders.

| Path | Reader it prepares for |
| --- | --- |
| `buildManifest` | Anyone. `github` content is kept only when the repository is known to be public, from its metadata or `repositoryIsPublic`. |
| `loadKnowledgeBase` | Whoever fetched the data. Set `readerIsCollaborator` to include collaborator content. |

Both drop the text, tree entries, folder listings and nodemap entries of hidden
files. `nodemap.yaml`, `structured-node-map.yaml` and the theme file count as
files too, so a rule can hide them. The rest of `config.yaml` always ships,
because the site needs it. The manifest also drops the `access` section itself. A rule that can't be
read throws. With rules in force, a document whose own `access` label is
anything but public, or can't be read, even in broken frontmatter, is left out of the manifest and named in
the output. A site with neither `default` nor `rules` is built as before.

These visibility filters are not a substitute for access control at the source,
storage or application boundary: GitHub still shows what it shows.

The [node-type registry](../src/node-types/registry.ts) stores type metadata
including layer, cluster and viewer key. Layer resolution prefers registered
`entityType`, then `source.type`, then `file`. Viewer keys are metadata, not
components. Graph queries (`getNode`, `findNodes`, `neighbors`, `related`,
`subgraph`, `shortestPath`) operate on the computed graph; see
[`query.ts`](../src/query.ts).

## Representation and rendering

`KBNode` carries graph-facing fields including `id`, `identity`, `source`,
`connections`, `content` and `rawContent`, with optional structured `data`,
`jsonld`, `display`, `entityType` and `sourceFile`. Exact types belong to Core.
Plain authored Markdown is parsed by
[`parseMarkdownFile`](../src/parser.ts); nodemap and structured-node mapping
are handled by [`nodemap.ts`](../src/nodemap.ts) and
[`structured-node-map.ts`](../src/structured-node-map.ts).

Authored files opting into `display: rich-markdown` are handled by
[`AuthoredRichMarkdownProvider`](../src/providers/authored-rich-markdown-provider.ts),
not emitted again by the plain authored provider. It adapts the rich-Markdown
package's blocks to `data.richMarkdown.blocks` (`kind`, `source`, optional
`hash` and `range`) and remaps references to local ids. The
[content-model builder](../src/content-model/builder.ts) instead emits
entity-oriented data and JSON-LD, resolving schema-defined connections in
multiple passes.

[`renderSafeMarkdown`](../src/safe-markdown.ts) renders Markdown with `marked`
then sanitizes HTML using an allowlist; it is not a DOM renderer. Consumers
decide how to display nodes, structured entities, rich blocks and graph views,
and must handle any additional untrusted data and rendering sinks safely.
Source edit helpers in [`source-edit.ts`](../src/source-edit.ts) construct
validation results, URLs, diffs and handoff data; applications decide whether
and how to apply changes.

## Validation and analysis

[`validateGraph`](../src/validate-graph.ts) accepts authored content and
optional manifest-like config, nodemap, tree and issue fields. It reports
errors and warnings for checks including broken links, duplicate ids,
clusters, nodemap paths, orphans and empty content. `ok` means zero errors;
warnings do not fail it. [`assessGraph`](../src/assess-graph.ts) scores
authored-link graph quality and optionally returns a gate result; the caller
decides whether to enforce it. Neither automatically runs during loading,
and both analyze the narrow authored inline-link graph rather than the final
provider graph with inferred edges.

[`deriveNeeds`, `compareContent` and `enrichFromManifest`](../src/catalogue/index.ts)
are data-in/data-out catalogue helpers. CLI output, exit codes, scheduling and
policy belong to callers. Golden fixtures in
[`src/__tests__`](../src/__tests__) and
[`src/catalogue/__tests__`](../src/catalogue/__tests__) document expected
analysis behavior.

## Caching and persistence

There are independent caches:

* The filesystem and GitHub source instances memoize their acquisition
  promises. Use a new instance when a fresh acquisition is needed.
* GitHub fetch helpers accept an optional [`CacheStore`](../src/github-client.ts)
  for cached responses and expose API/rate-limit errors. Their current public
  fetch paths do not pass an ETag for conditional requests; this cache is
  distinct from graph derivation caching. Cache keys do not uniformly include
  the branch, so callers should scope or invalidate the cache accordingly.
* The optional graph store is **off by default**. Pass an `EngineEnv` with
  `VITE_KB_GRAPH_STORE: 'sqlite'` to enable it; unsupported values throw.
  No ambient environment is read by the store configuration.

The [store orchestrator](../src/store/store-orchestrator.ts) stores cumulative
provider-node prefixes, not a finished graph. Keys combine source, config,
provider-specific input, version constants and the preceding prefix hash
([fingerprint implementation](../src/store/fingerprint.ts)); hashing requires
Web Crypto `SubtleCrypto`. A cache hit validates and clones the stored result;
transforms, cluster extraction and graph assembly run again on every load.
When derivation behavior changes, the derivation version is part of the cache
invalidation contract. Since `listFiles` is a function and omitted from
fingerprints, custom sources should ensure their relevant file inputs are
represented in the serializable bundle rather than rely on hidden state.

[`SQLiteGraphStore`](../src/store/sqlite-graph-store.ts) implements Core's
`GraphStore` using sql.js. The default byte store uses IndexedDB; Node callers
must supply an appropriate `SqliteByteStore`, such as
`MemorySqliteByteStore` for process-local use, and may supply `locateFile`
for the WASM asset. Persistent storage requires a durable host-provided byte
store where IndexedDB is unavailable. The store is optional derived-data
storage, not the source of truth; acquisition still happens before lookup.
See the [store tests](../src/store/__tests__) and
[pipeline idempotency tests](../src/__tests__/pipeline-idempotency.test.ts).
