import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { makeRepo, acorde, writeAndCommit } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb } from '../src/db.ts';
import { pidAlive } from '../src/commands/land/queue.ts';

function throwingKill(code: string): (pid: number, signal: number) => void {
  return () => {
    const err = new Error(code) as NodeJS.ErrnoException;
    err.code = code;
    throw err;
  };
}

test('pidAlive treats EPERM as alive (pid owned by another OS user)', () => {
  assert.equal(pidAlive(12345, throwingKill('EPERM')), true);
});

test('pidAlive treats ESRCH as dead (no such process)', () => {
  assert.equal(pidAlive(12345, throwingKill('ESRCH')), false);
});

test('pidAlive reports a signalable pid as alive (real process.kill)', () => {
  assert.equal(pidAlive(process.pid), true);
});

test('pidAlive reports an exited pid as dead (real process.kill)', () => {
  const dead = spawnSync('true').pid as number; // pid of an already-exited process
  assert.equal(pidAlive(dead), false);
});

test('a land recovers land_queue rows left running by a crashed land', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const start = JSON.parse(
      (await acorde(['start', 'recuperar cola', '--json'], { cwd: repo.dir })).stdout,
    ) as { task_id: string; worktree_path: string };
    await writeAndCommit(start.worktree_path, 'src/r.ts', 'export const r = 1;\n', 'feat: r');

    // simulate a land that died before its cleanup ran (e.g. kill -9): the
    // lock is held by a dead pid and its land_queue row is still 'running'
    const dead = spawnSync('true').pid as number;
    const db = openDb(await findCommonDir(repo.dir));
    const orphanId = db
      .prepare(
        "INSERT INTO land_queue (task_id, status, enqueued_at, started_at) VALUES (?, 'running', ?, ?)",
      )
      .run(start.task_id, Date.now() - 60_000, Date.now() - 60_000).lastInsertRowid;
    db.prepare(
      'UPDATE land_lock SET holder_pid = ?, holder_task = ?, acquired_at = ?, heartbeat = ? WHERE id = 1',
    ).run(dead, start.task_id, Date.now() - 60_000, Date.now() - 60_000);
    db.close();

    const r = await acorde(['land', '--json'], { cwd: start.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);

    const db2 = openDb(await findCommonDir(repo.dir));
    const orphan = db2.prepare('SELECT status FROM land_queue WHERE id = ?').get(orphanId) as {
      status: string;
    };
    assert.equal(orphan.status, 'failed'); // never 'running' forever
    const running = db2
      .prepare("SELECT COUNT(*) AS n FROM land_queue WHERE status = 'running'")
      .get() as { n: number };
    assert.equal(running.n, 0);
    db2.close();
  } finally {
    await repo.cleanup();
  }
});
