import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, acorde, writeAndCommit } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb } from '../src/db.ts';

async function startTask(repoDir: string, intent: string) {
  const r = await acorde(['start', intent, '--json'], { cwd: repoDir });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout) as { task_id: string; worktree_path: string };
}

test('caso C: two simultaneous lands serialize and neither commit is lost', async () => {
  const repo = await makeRepo();
  try {
    // slow tests force the two lands to overlap in time
    await acorde(['init', '--test-command', 'sleep 2'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'archivo uno');
    const t2 = await startTask(repo.dir, 'archivo dos');
    await writeAndCommit(t1.worktree_path, 'src/uno.ts', 'export const uno = 1;\n', 'feat: uno');
    await writeAndCommit(t2.worktree_path, 'src/dos.ts', 'export const dos = 2;\n', 'feat: dos');

    const [r1, r2] = await Promise.all([
      acorde(['land', '--json'], { cwd: t1.worktree_path }),
      acorde(['land', '--json'], { cwd: t2.worktree_path }),
    ]);
    assert.equal(r1.code, 0, r1.stdout + r1.stderr);
    assert.equal(r2.code, 0, r2.stdout + r2.stderr);

    const merges = (await repo.git(['log', '--merges', '--oneline', 'main'])).trim().split('\n');
    assert.equal(merges.length, 2);
    const files = await repo.git(['ls-tree', '-r', '--name-only', 'main']);
    assert.ok(files.includes('src/uno.ts'));
    assert.ok(files.includes('src/dos.ts'));

    const db = openDb(await findCommonDir(repo.dir));
    const done = db.prepare("SELECT COUNT(*) AS n FROM land_queue WHERE status = 'done'").get() as {
      n: number;
    };
    assert.equal(done.n, 2);
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('land --no-wait returns code 6 immediately when the lock is held', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t = await startTask(repo.dir, 'bloqueada');
    await writeAndCommit(t.worktree_path, 'src/x.ts', 'export const x = 1;\n', 'feat: x');

    // hold the lock from this test process (alive pid, fresh heartbeat)
    const db = openDb(await findCommonDir(repo.dir));
    db.prepare(
      'UPDATE land_lock SET holder_pid = ?, holder_task = ?, acquired_at = ?, heartbeat = ? WHERE id = 1',
    ).run(process.pid, 'otra-tarea', Date.now(), Date.now());
    db.close();

    const r = await acorde(['land', '--no-wait', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 6);
    const out = JSON.parse(r.stdout);
    assert.equal(out.reason, 'busy');
    assert.equal(out.holder_task, 'otra-tarea');
  } finally {
    await repo.cleanup();
  }
});

test('a land that finds the lock busy must not touch acorde-land worktrees', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t = await startTask(repo.dir, 'espectadora');
    await writeAndCommit(t.worktree_path, 'src/x.ts', 'export const x = 1;\n', 'feat: x');

    // a live holder (this process) is mid-land with its temp worktree registered
    const live = `${repo.dir}-acorde-land-live`;
    await repo.git(['worktree', 'add', '--detach', live, 'main']);
    const db = openDb(await findCommonDir(repo.dir));
    db.prepare(
      'UPDATE land_lock SET holder_pid = ?, holder_task = ?, acquired_at = ?, heartbeat = ? WHERE id = 1',
    ).run(process.pid, 'landeando', Date.now(), Date.now());
    db.close();

    const r = await acorde(['land', '--no-wait', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 6);
    // the holder's temp worktree survived: only the lock owner may clean
    assert.ok((await repo.git(['worktree', 'list'])).includes('acorde-land-live'));
  } finally {
    await repo.cleanup();
  }
});
