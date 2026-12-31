import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, acorde, writeAndCommit } from './helpers/fixtures.ts';

interface StatusTask {
  id: string;
  intent: string;
  touches: string[];
  changed_files: string[];
  risks: Array<{ type: string; other_task?: string; symbol?: string }>;
}

test('status lists active tasks with declared scope and real diff', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = JSON.parse(
      (await acorde(['start', 'uno', '--touches', 'src/uno.ts', '--json'], { cwd: repo.dir }))
        .stdout,
    );
    const t2 = JSON.parse(
      (await acorde(['start', 'dos', '--touches', 'docs/**', '--json'], { cwd: repo.dir })).stdout,
    );
    await writeAndCommit(t1.worktree_path, 'src/uno.ts', 'export const u = 1;\n', 'feat: uno');
    await writeAndCommit(t2.worktree_path, 'docs/nota.md', 'hola\n', 'docs: nota');

    const r = await acorde(['status', '--json'], { cwd: repo.dir });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    const tasks = out.tasks as StatusTask[];
    assert.equal(tasks.length, 2);
    const s1 = tasks.find((t) => t.id === t1.task_id)!;
    assert.deepEqual(s1.touches, ['src/uno.ts']);
    assert.deepEqual(s1.changed_files, ['src/uno.ts']);
    const s2 = tasks.find((t) => t.id === t2.task_id)!;
    assert.deepEqual(s2.changed_files, ['docs/nota.md']);
    assert.deepEqual(s1.risks, []);
  } finally {
    await repo.cleanup();
  }
});

test('status surfaces contract risks between active tasks', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = JSON.parse(
      (await acorde(['start', 'cambiar contrato', '--json'], { cwd: repo.dir })).stdout,
    );
    const t2 = JSON.parse(
      (
        await acorde(
          ['start', 'usar contrato', '--assumes', 'src/contract.ts#price', '--json'],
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

    const out = JSON.parse((await acorde(['status', '--json'], { cwd: repo.dir })).stdout);
    const tasks = out.tasks as StatusTask[];
    const s2 = tasks.find((t) => t.id === t2.task_id)!;
    assert.ok(
      s2.risks.some((w) => w.type === 'assumed-changed' && w.other_task === t1.task_id),
      JSON.stringify(s2.risks),
    );
    const s1 = tasks.find((t) => t.id === t1.task_id)!;
    assert.ok(
      s1.risks.some((w) => w.type === 'i-broke-others' && w.other_task === t2.task_id),
      JSON.stringify(s1.risks),
    );
  } finally {
    await repo.cleanup();
  }
});

test('status with no active tasks returns an empty list with code 0', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const r = await acorde(['status', '--json'], { cwd: repo.dir });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout).tasks, []);
  } finally {
    await repo.cleanup();
  }
});
