/**
 * Reserves the ids and identities of withheld authored files, which the
 * content providers never receive, so that `buildGraph` won't resolve an address
 * that names one to some other node.
 */
import type { KBConfig, KBNode } from '@anokye-labs/kbexplorer-core';
import type { GraphProvider, ProviderResult } from '../providers';
import { AuthoredProvider } from './authored-provider';
import { AuthoredRichMarkdownProvider } from './authored-rich-markdown-provider';

export class WithheldOwnershipProvider implements GraphProvider {
  id = 'withheld-ownership';
  name = 'Withheld Ownership';
  dependencies: string[] = [];

  constructor(
    private readonly withheldContent: Record<string, string>,
    private readonly displayPath?: (path: string) => string,
  ) {}

  async resolve(config: KBConfig): Promise<ProviderResult> {
    const parsers = [
      new AuthoredProvider(this.withheldContent, null, undefined, undefined, undefined, this.displayPath),
      new AuthoredRichMarkdownProvider(this.withheldContent, this.displayPath),
    ];
    const parsed = await Promise.all(parsers.map(parser => parser.resolve(config, [])));
    // Only what address resolution needs: nothing else in the file survives.
    const nodes = parsed.flatMap(result => result.nodes).map((node): KBNode => ({
      id: node.id,
      ...(node.identity ? { identity: node.identity } : {}),
      title: '',
      cluster: '',
      content: '',
      rawContent: '',
      connections: [],
      source: { type: 'authored', file: '' },
      access: { classification: 'restricted' },
    }));
    return { nodes, edges: [] };
  }
}
