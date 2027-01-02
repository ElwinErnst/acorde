import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, writeAndCommit } from './helpers/fixtures.ts';
import { referencedSymbols } from '../src/references.ts';

function sorted(refs: { file: string; symbol: string }[]): string[] {
  return refs.map((r) => `${r.file}#${r.symbol}`).sort();
}

test('referencedSymbols extracts named, aliased, default and namespace imports', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'src/util.ts', 'const x = 1;\nexport default x;\n', 'feat: util');
    await writeAndCommit(
      repo.dir,
      'src/consumer.ts',
      [
        "import { price } from './contract.ts';",
        "import { price as cost } from './contract.ts';",
        "import def from './util.ts';",
        "import * as all from './util.ts';",
        'export const v = price(1) + cost(2) + def + Object.keys(all).length;',
      ].join('\n') + '\n',
      'feat: consumer',
    );
    const refs = await referencedSymbols({ repoDir: repo.dir, ref: 'HEAD', file: 'src/consumer.ts' });
    assert.deepEqual(sorted(refs), [
      'src/contract.ts#price',
      'src/util.ts#*',
      'src/util.ts#default',
    ]);
  } finally {
    await repo.cleanup();
  }
});

test('referencedSymbols covers re-exports, export-star and type-only imports', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'src/types.ts', 'export interface Config { retries: number }\n', 'feat: types');
    await writeAndCommit(
      repo.dir,
      'src/barrel.ts',
      [
        "export { price } from './contract.ts';",
        "export * from './types.ts';",
        "import type { Config } from './types.ts';",
        'export const c: Config | null = null;',
      ].join('\n') + '\n',
      'feat: barrel',
    );
    const refs = await referencedSymbols({ repoDir: repo.dir, ref: 'HEAD', file: 'src/barrel.ts' });
    assert.deepEqual(sorted(refs), [
      'src/contract.ts#price',
      'src/types.ts#*',
      'src/types.ts#Config',
    ]);
  } finally {
    await repo.cleanup();
  }
});

test('referencedSymbols resolves extensionless and index specifiers against the tree at ref', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'src/lib/index.ts', 'export const lib = 1;\n', 'feat: lib');
    await writeAndCommit(
      repo.dir,
      'src/consumer.ts',
      [
        "import { price } from './contract';",
        "import { lib } from './lib';",
        'export const v = price(1) + lib;',
      ].join('\n') + '\n',
      'feat: consumer',
    );
    const refs = await referencedSymbols({ repoDir: repo.dir, ref: 'HEAD', file: 'src/consumer.ts' });
    assert.deepEqual(sorted(refs), ['src/contract.ts#price', 'src/lib/index.ts#lib']);
  } finally {
    await repo.cleanup();
  }
});

test('referencedSymbols ignores package imports and unresolvable relative specifiers', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(
      repo.dir,
      'src/consumer.ts',
      [
        "import ts from 'typescript';",
        "import { join } from 'node:path';",
        "import { ghost } from './missing.ts';",
        'export const v = join(String(ts), String(ghost));',
      ].join('\n') + '\n',
      'feat: consumer',
    );
    const refs = await referencedSymbols({ repoDir: repo.dir, ref: 'HEAD', file: 'src/consumer.ts' });
    assert.deepEqual(refs, []);
  } finally {
    await repo.cleanup();
  }
});

test('referencedSymbols reads the file at ref, not the working tree, and returns [] for a missing file', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(
      repo.dir,
      'src/consumer.ts',
      "import { price } from './contract.ts';\nexport const v = price(1);\n",
      'feat: consumer v1',
    );
    const c1 = (await repo.git(['rev-parse', 'HEAD'])).trim();
    await writeAndCommit(repo.dir, 'src/consumer.ts', 'export const v = 2;\n', 'feat: consumer v2');

    const atC1 = await referencedSymbols({ repoDir: repo.dir, ref: c1, file: 'src/consumer.ts' });
    assert.deepEqual(sorted(atC1), ['src/contract.ts#price']);
    const atHead = await referencedSymbols({ repoDir: repo.dir, ref: 'HEAD', file: 'src/consumer.ts' });
    assert.deepEqual(atHead, []);
    const ghost = await referencedSymbols({ repoDir: repo.dir, ref: 'HEAD', file: 'src/ghost.ts' });
    assert.deepEqual(ghost, []);
  } finally {
    await repo.cleanup();
  }
});
