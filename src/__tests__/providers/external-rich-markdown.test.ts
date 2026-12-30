import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '../../default-config'
import { orchestrate } from '../../orchestrator'
import { loadExternalProviders } from '../../plugin-loader'
import { ProviderRegistry } from '../../providers'
import { AuthoredRichMarkdownProvider } from '../../providers/authored-rich-markdown-provider'

const PACKAGE = '@anokye-labs/kbexplorer-provider-rich-markdown'
const DESIGN = `---
id: design
---
# Design

See [the target](kg://target){rel=leads} <script>alert(1)</script>

\`\`\`mermaid
graph TD
\`\`\`
`

/** Load documents the way the package's documentation describes. */
describe('rich-Markdown documents loaded through `providers:`', () => {
  let cwd: string
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'kbx-external-'))
  })
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  async function load(files: Record<string, string>) {
    for (const [path, raw] of Object.entries(files)) await writeFile(join(cwd, path), raw)
    const providers = await loadExternalProviders(
      Object.keys(files).map(path => ({
        type: 'rich-markdown', name: path, cluster: 'docs', module: PACKAGE, options: { path, cwd },
      })),
    )
    const registry = new ProviderRegistry()
    for (const provider of providers) registry.register(provider)
    return orchestrate(registry, DEFAULT_CONFIG)
  }

  it('have a body, rendered safely', async () => {
    const { nodes } = await load({ 'design.md': DESIGN, 'target.md': '---\nid: target\n---\n# T' })
    const design = nodes.find(n => n.id === 'design')!
    expect(design.content).toContain('<h1')
    expect(design.content).toContain('language-mermaid')
    expect(design.content).not.toContain('<script')
  })

  it('link to each other by address', async () => {
    const { edges } = await load({ 'design.md': DESIGN, 'target.md': '---\nid: target\n---\n# T' })
    expect(edges).toContainEqual(expect.objectContaining({ from: 'design', to: 'target', relation: 'leads' }))
  })
})

describe('external provider content', () => {
  it('is left alone when the provider rendered it, or has nothing to render', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kbx-external-'))
    const base = "title: 't', cluster: 'c', connections: [], source: { type: 'readme' }"
    await writeFile(join(cwd, 'p.mjs'), `export default () => ({ id: 'p', name: 'p', resolve: async () => ({ edges: [], nodes: [
      { id: 'own', content: '<b>own</b>', rawContent: '# raw', ${base} },
      { id: 'none', content: '', rawContent: '', ${base} },
    ] }) })`)
    const [provider] = await loadExternalProviders(
      [{ type: 'x', name: 'x', cluster: 'c', module: './p.mjs' }], { importBaseUrl: `${cwd}/` },
    )
    const { nodes } = await provider!.resolve(DEFAULT_CONFIG, [])
    expect(nodes.map(n => n.content)).toEqual(['<b>own</b>', ''])
    await rm(cwd, { recursive: true, force: true })
  })
})

describe('authored rich-Markdown ids', () => {
  it('come from the frontmatter, else the file name, whatever the package falls back to', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { nodes } = await new AuthoredRichMarkdownProvider({
      'content/guides/My Guide.md': '---\ndisplay: rich-markdown\n---\nx',
      'content/guides/b.md': '---\nid: own-id\ndisplay: rich-markdown\n---\nx',
    }).resolve(DEFAULT_CONFIG, [])
    expect(nodes.map(n => n.id)).toEqual(['my-guide', 'own-id'])
    expect(nodes[0]!.identity).toBe('urn:content:my-guide')
  })
})
