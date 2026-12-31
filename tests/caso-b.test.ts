import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, writeAndCommit, acorde, gitIn } from './helpers/fixtures.ts';

test(
  'caso B: contrato roto sin conflicto de líneas → land bloqueado con código 3',
  async () => {
    const repo = await makeRepo(); // brings src/contract.ts: price(n: number): number
    try {
      const init = await acorde(['init', '--test-command', 'true', '--json'], { cwd: repo.dir });
      assert.equal(init.code, 0, init.stderr);

      const t1 = JSON.parse(
        (
          await acorde(
            ['start', 'cambiar price', '--touches', 'src/contract.ts', '--json'],
            { cwd: repo.dir },
          )
        ).stdout,
      );
      const t2 = JSON.parse(
        (
          await acorde(
            [
              'start',
              'usar price',
              '--touches',
              'src/consumer.ts',
              '--assumes',
              'src/contract.ts#price',
              '--json',
            ],
            { cwd: repo.dir },
          )
        ).stdout,
      );

      // t1 changes the contract: price now returns { net, tax }
      await writeAndCommit(
        t1.worktree_path,
        'src/contract.ts',
        'export function price(n: number): { net: number; tax: number } {\n  return { net: n, tax: n * 0.21 };\n}\n',
        'feat: price returns breakdown',
      );
      const land1 = await acorde(['land', '--json'], { cwd: t1.worktree_path });
      assert.equal(land1.code, 0, land1.stdout + land1.stderr);

      // t2 uses the old contract IN ANOTHER FILE: Git would merge clean
      await writeAndCommit(
        t2.worktree_path,
        'src/consumer.ts',
        'import { price } from "./contract.ts";\nexport const total: number = price(100) + 1;\n',
        'feat: consumer uses price as number',
      );
      const mainBefore = (await repo.git(['rev-parse', 'main'])).trim();
      const land2 = await acorde(['land', '--json'], { cwd: t2.worktree_path });

      assert.equal(land2.code, 3); // broken contract
      const out = JSON.parse(land2.stdout);
      assert.equal(out.ok, false);
      assert.equal(out.broken_contracts[0].file, 'src/contract.ts');
      assert.equal(out.broken_contracts[0].symbol, 'price');
      assert.notEqual(
        out.broken_contracts[0].signature_at_start,
        out.broken_contracts[0].signature_now,
      );
      assert.equal((await repo.git(['rev-parse', 'main'])).trim(), mainBefore); // main intact
    } finally {
      await repo.cleanup();
    }
  },
);

test('caso B epílogo: land unblocks once the task integrates the new contract', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true', '--json'], { cwd: repo.dir });
    const t1 = JSON.parse(
      (await acorde(['start', 'cambiar price', '--json'], { cwd: repo.dir })).stdout,
    );
    const t2 = JSON.parse(
      (
        await acorde(
          ['start', 'usar price', '--assumes', 'src/contract.ts#price', '--json'],
          { cwd: repo.dir },
        )
      ).stdout,
    );
    await writeAndCommit(
      t1.worktree_path,
      'src/contract.ts',
      'export function price(n: number): { net: number; tax: number } {\n  return { net: n, tax: n * 0.21 };\n}\n',
      'feat: breakdown',
    );
    assert.equal((await acorde(['land', '--json'], { cwd: t1.worktree_path })).code, 0);
    await writeAndCommit(
      t2.worktree_path,
      'src/consumer.ts',
      'import { price } from "./contract.ts";\nexport const total: number = price(100) + 1;\n',
      'feat: old contract',
    );
    assert.equal((await acorde(['land', '--json'], { cwd: t2.worktree_path })).code, 3);

    // the agent reacts: integrates current main and adapts to the NEW contract
    const t2git = gitIn(t2.worktree_path);
    await t2git(['merge', 'main']);
    await writeAndCommit(
      t2.worktree_path,
      'src/consumer.ts',
      'import { price } from "./contract.ts";\nexport const total: number = price(100).net + 1;\n',
      'fix: adapt to breakdown contract',
    );
    const r = await acorde(['land', '--json'], { cwd: t2.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
  } finally {
    await repo.cleanup();
  }
});
