# Agents — kbexplorer-engine

`@anokye-labs/kbexplorer-engine` is a new package in the kbexplorer stack.
Keep it runtime-agnostic by construction: the root engine surface should remain
portable across Node and browser-like environments unless a later store task adds
an explicit runtime shim.

## Stack

TypeScript, built with `tsup` (ESM + CJS + `.d.ts`), tested with `vitest`.

Two TypeScript versions are installed on purpose. `@typescript/native` is
TypeScript 7 and provides the `tsc` command. `typescript` is TypeScript 6, which
`tsup` needs to write the `.d.ts` files. Keep both names: npm decides which `tsc`
wins from them.

## Build / Test

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Compatibility

- Target Node `>=22.12`.
- Keep browser/DOM access out of the core engine surface.
- Preserve the package's public entry points (`.`, `./sources`, `./store`).

## Quality bar

Before pushing, every gate must pass:

```bash
npm run lint
npm run typecheck
npm run coverage
npm run build
```

- Coverage floors enforced in CI (`vitest.config.ts`): 85% statements, 72% branches, 82% functions, 88% lines. `src/safe-markdown.ts`, `src/orchestrator.ts`, and `src/store/config.ts` are pinned at 100% across all four metrics.
- Never lower a threshold, raise it when coverage rises, and do not add coverage-ignore comments.
- Write tests first for behavior changes.
