import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, acorde, writeAndCommit, gitIn } from './helpers/fixtures.ts';

async function startTask(repoDir: string, intent: string, extra: string[] = []) {
  const r = await acorde(['start', intent, '--json', ...extra], { cwd: repoDir });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout) as { task_id: string; worktree_path: string; branch: string };
}

test('check flags files outside the declared scope with code 2', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t = await startTask(repo.dir, 'solo api', ['--touches', 'src/api/**']);
    await writeAndCommit(t.worktree_path, 'src/other.ts', 'export const o = 1;\n', 'feat: other');
    const r = await acorde(['check', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 2);
    const out = JSON.parse(r.stdout);
    assert.ok(out.out_of_scope.includes('src/other.ts'));
  } finally {
    await repo.cleanup();
  }
});

test('check reports overlaps when two tasks changed the same file', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'uno');
    const t2 = await startTask(repo.dir, 'dos');
    await writeAndCommit(t1.worktree_path, 'src/shared.ts', 'export const s = 1;\n', 'feat: s1');
    await writeAndCommit(t2.worktree_path, 'src/shared.ts', 'export const s = 2;\n', 'feat: s2');

    const r1 = await acorde(['check', '--json'], { cwd: t1.worktree_path });
    assert.equal(r1.code, 2);
    const out1 = JSON.parse(r1.stdout);
    assert.ok(
      out1.overlaps.some(
        (o: { file: string; other_task: string }) =>
          o.file === 'src/shared.ts' && o.other_task === t2.task_id,
      ),
    );
    const out2 = JSON.parse((await acorde(['check', '--json'], { cwd: t2.worktree_path })).stdout);
    assert.ok(
      out2.overlaps.some(
        (o: { file: string; other_task: string }) =>
          o.file === 'src/shared.ts' && o.other_task === t1.task_id,
      ),
    );
  } finally {
    await repo.cleanup();
  }
});

test('check warns assumed-changed and i-broke-others before anyone lands', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'cambiar contrato', ['--touches', 'src/contract.ts']);
    const t2 = await startTask(repo.dir, 'usar contrato', [
      '--touches',
      'src/consumer.ts',
      '--assumes',
      'src/contract.ts#price',
    ]);
    await writeAndCommit(
      t1.worktree_path,
      'src/contract.ts',
      'export function price(n: number): { net: number; tax: number } {\n  return { net: n, tax: n * 0.21 };\n}\n',
      'feat: breakdown',
    );

    const out2 = JSON.parse((await acorde(['check', '--json'], { cwd: t2.worktree_path })).stdout);
    assert.ok(
      out2.contract_warnings.some(
        (w: { type: string; symbol: string; other_task: string }) =>
          w.type === 'assumed-changed' && w.symbol === 'price' && w.other_task === t1.task_id,
      ),
      JSON.stringify(out2.contract_warnings),
    );

    const out1 = JSON.parse((await acorde(['check', '--json'], { cwd: t1.worktree_path })).stdout);
    assert.ok(
      out1.contract_warnings.some(
        (w: { type: string; symbol: string; other_task: string }) =>
          w.type === 'i-broke-others' && w.symbol === 'price' && w.other_task === t2.task_id,
      ),
      JSON.stringify(out1.contract_warnings),
    );
  } finally {
    await repo.cleanup();
  }
});

test('check simulates merges without touching the other worktrees', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'tasa 30');
    const t2 = await startTask(repo.dir, 'tasa 40');
    await writeAndCommit(
      t1.worktree_path,
      'src/contract.ts',
      'export function price(n: number): number {\n  return n * 1.3;\n}\n',
      'feat: 30',
    );
    await writeAndCommit(
      t2.worktree_path,
      'src/contract.ts',
      'export function price(n: number): number {\n  return n * 1.4;\n}\n',
      'feat: 40',
    );
    const t2git = gitIn(t2.worktree_path);
    const t2Head = (await t2git(['rev-parse', 'HEAD'])).trim();

    const r = await acorde(['check', '--json'], { cwd: t1.worktree_path });
    assert.equal(r.code, 2);
    const out = JSON.parse(r.stdout);
    assert.ok(
      out.merge_simulations.some(
        (m: { other_task: string; clean: boolean }) => m.other_task === t2.task_id && !m.clean,
      ),
    );
    // t2's worktree stayed untouched
    assert.equal((await t2git(['rev-parse', 'HEAD'])).trim(), t2Head);
    assert.equal((await t2git(['status', '--porcelain'])).trim(), '');
  } finally {
    await repo.cleanup();
  }
});

test('check with nothing to report exits 0 with empty findings', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t = await startTask(repo.dir, 'tranquila', ['--touches', 'src/**']);
    await writeAndCommit(t.worktree_path, 'src/calm.ts', 'export const c = 1;\n', 'feat: calm');
    const r = await acorde(['check', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 0, r.stdout);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.out_of_scope, []);
    assert.deepEqual(out.overlaps, []);
    assert.deepEqual(out.contract_warnings, []);
    assert.deepEqual(out.merge_simulations, []);
  } finally {
    await repo.cleanup();
  }
});

test('check does not blame a task for main changes it merged in', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'cambiar contrato', ['--touches', 'src/contract.ts']);
    const t2 = await startTask(repo.dir, 'solo consumer', ['--touches', 'src/consumer.ts']);
    await writeAndCommit(
      t1.worktree_path,
      'src/contract.ts',
      'export function price(n: number): { net: number; tax: number } {\n  return { net: n, tax: n * 0.21 };\n}\n',
      'feat: breakdown',
    );
    assert.equal((await acorde(['land', '--json'], { cwd: t1.worktree_path })).code, 0);

    // t2 integrates landed main (the move land itself recommends), then does its own work
    await gitIn(t2.worktree_path)(['merge', 'main']);
    await writeAndCommit(
      t2.worktree_path,
      'src/consumer.ts',
      'export const c = 1;\n',
      'feat: consumer',
    );
    const r = await acorde(['check', '--json'], { cwd: t2.worktree_path });
    const out = JSON.parse(r.stdout);
    assert.ok(!out.out_of_scope.includes('src/contract.ts'), JSON.stringify(out.out_of_scope));
    assert.ok(
      !out.contract_warnings.some(
        (w: { type: string; file: string }) =>
          w.type === 'i-broke-others' && w.file === 'src/contract.ts',
      ),
      JSON.stringify(out.contract_warnings),
    );
  } finally {
    await repo.cleanup();
  }
});
