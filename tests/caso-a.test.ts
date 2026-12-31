import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, acorde, writeAndCommit } from './helpers/fixtures.ts';

test('caso A: start warns when scopes overlap with another active task', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = JSON.parse(
      (await acorde(['start', 'api ancha', '--touches', 'src/api/**', '--json'], {
        cwd: repo.dir,
      })).stdout,
    );
    assert.deepEqual(t1.warnings, []);

    const t2 = await acorde(
      ['start', 'tocar users', '--touches', 'src/api/users.ts', '--json'],
      { cwd: repo.dir },
    );
    assert.equal(t2.code, 0); // warning, never a block
    const out2 = JSON.parse(t2.stdout);
    assert.equal(out2.warnings.length, 1);
    assert.equal(out2.warnings[0].type, 'overlap');
    assert.equal(out2.warnings[0].other_task, t1.task_id);
    assert.deepEqual(out2.warnings[0].globs, ['src/api/users.ts', 'src/api/**']);

    const t3 = await acorde(['start', 'docs aparte', '--touches', 'docs/**', '--json'], {
      cwd: repo.dir,
    });
    assert.deepEqual(JSON.parse(t3.stdout).warnings, []);
  } finally {
    await repo.cleanup();
  }
});

test('landed tasks no longer produce overlap warnings', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = JSON.parse(
      (await acorde(['start', 'landeada', '--touches', 'src/**', '--json'], {
        cwd: repo.dir,
      })).stdout,
    );
    await writeAndCommit(t1.worktree_path, 'src/a.ts', 'export const a = 1;\n', 'feat: a');
    assert.equal((await acorde(['land', '--json'], { cwd: t1.worktree_path })).code, 0);

    const t2 = await acorde(['start', 'nueva', '--touches', 'src/b.ts', '--json'], {
      cwd: repo.dir,
    });
    assert.deepEqual(JSON.parse(t2.stdout).warnings, []);
  } finally {
    await repo.cleanup();
  }
});
