import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, acorde, writeAndCommit } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb } from '../src/db.ts';

test('land --timeout waits bounded and exits 6 with the same busy shape as --no-wait', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t = JSON.parse(
      (await acorde(['start', 'esperar con tope', '--json'], { cwd: repo.dir })).stdout,
    ) as { worktree_path: string };
    await writeAndCommit(t.worktree_path, 'src/t.ts', 'export const t = 1;\n', 'feat: t');

    // hold the lock from this live test process (fresh heartbeat) so the
    // waiting land can only leave through its --timeout
    const db = openDb(await findCommonDir(repo.dir));
    db.prepare(
      'UPDATE land_lock SET holder_pid = ?, holder_task = ?, acquired_at = ?, heartbeat = ? WHERE id = 1',
    ).run(process.pid, 'otra-tarea', Date.now(), Date.now());
    db.close();

    const before = Date.now();
    const r = await acorde(['land', '--timeout', '1', '--json'], { cwd: t.worktree_path });
    const elapsed = Date.now() - before;
    assert.equal(r.code, 6, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.reason, 'busy'); // frozen busy shape (protocol §3)
    assert.equal(out.holder_task, 'otra-tarea');
    assert.ok(elapsed >= 1000, `returned before the timeout: ${elapsed}ms`);
    assert.ok(elapsed < 25_000, `timeout not honored: ${elapsed}ms`);
  } finally {
    await repo.cleanup();
  }
});

test('land --timeout with a free lock lands normally', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t = JSON.parse(
      (await acorde(['start', 'aterrizar con tope', '--json'], { cwd: repo.dir })).stdout,
    ) as { worktree_path: string };
    await writeAndCommit(t.worktree_path, 'src/t.ts', 'export const t = 1;\n', 'feat: t');

    const r = await acorde(['land', '--timeout', '60', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
  } finally {
    await repo.cleanup();
  }
});

test('land --timeout rejects a non-positive or non-numeric value with code 1', async () => {
  const repo = await makeRepo();
  try {
    // a negative needs the = form: bare `--timeout -5` is a parseArgs usage
    // error on its own (also code 1), never reaching the range check
    for (const bad of [['--timeout', '0'], ['--timeout=-5'], ['--timeout', 'nope']]) {
      const r = await acorde(['land', ...bad, '--json'], { cwd: repo.dir });
      assert.equal(r.code, 1, `${bad.join(' ')}: ${r.stdout + r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.match(String(out.error), /positive/);
    }
  } finally {
    await repo.cleanup();
  }
});
