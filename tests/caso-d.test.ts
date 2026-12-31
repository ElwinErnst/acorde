import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeRepo, acorde, writeAndCommit, CLI_PATH } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb } from '../src/db.ts';
import { tryAcquire } from '../src/commands/land/queue.ts';

async function waitFor(cond: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('caso D: a land killed mid-tests leaves main intact and a retry succeeds', async () => {
  const repo = await makeRepo();
  const flag = join(tmpdir(), `acorde-flag-${randomUUID()}`);
  try {
    await acorde(['init', '--test-command', `touch ${flag} && sleep 60`], { cwd: repo.dir });
    const start = JSON.parse(
      (await acorde(['start', 'morir landeando', '--json'], { cwd: repo.dir })).stdout,
    );
    await writeAndCommit(start.worktree_path, 'src/x.ts', 'export const x = 1;\n', 'feat: x');
    const mainBefore = (await repo.git(['rev-parse', 'main'])).trim();

    const child = spawn(process.execPath, [CLI_PATH, 'land'], {
      cwd: start.worktree_path,
      stdio: 'ignore',
    });
    await waitFor(() => existsSync(flag), 15_000); // merge done, tests running
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));

    // main untouched; lock left behind by a dead pid
    assert.equal((await repo.git(['rev-parse', 'main'])).trim(), mainBefore);
    const db = openDb(await findCommonDir(repo.dir));
    const lock = db.prepare('SELECT holder_pid FROM land_lock WHERE id = 1').get() as {
      holder_pid: number | null;
    };
    assert.equal(lock.holder_pid, child.pid);
    db.close();

    // retry: fast tests now; stale lock is stolen, orphan worktree cleaned, land succeeds
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const r = await acorde(['land', '--json'], { cwd: start.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.notEqual((await repo.git(['rev-parse', 'main'])).trim(), mainBefore);
    assert.ok(!(await repo.git(['worktree', 'list'])).includes('acorde-land-'));
    const db2 = openDb(await findCommonDir(repo.dir));
    const lock2 = db2.prepare('SELECT holder_pid FROM land_lock WHERE id = 1').get() as {
      holder_pid: number | null;
    };
    assert.equal(lock2.holder_pid, null);
    db2.close();
  } finally {
    await rm(flag, { force: true });
    await repo.cleanup();
  }
});

test('tryAcquire steals a lock whose holder pid is dead', async () => {
  const repo = await makeRepo();
  try {
    const dead = spawnSync('true').pid as number; // pid of an already-exited process
    const db = openDb(await findCommonDir(repo.dir));
    db.prepare(
      'UPDATE land_lock SET holder_pid = ?, holder_task = ?, acquired_at = ?, heartbeat = ? WHERE id = 1',
    ).run(dead, 'muerta', Date.now(), Date.now());
    assert.equal(tryAcquire(db, 'nueva'), true);
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('tryAcquire steals a lock whose heartbeat went stale even with a live pid', async () => {
  const repo = await makeRepo();
  try {
    const db = openDb(await findCommonDir(repo.dir));
    db.prepare(
      'UPDATE land_lock SET holder_pid = ?, holder_task = ?, acquired_at = ?, heartbeat = ? WHERE id = 1',
    ).run(process.pid, 'colgada', Date.now() - 120_000, Date.now() - 60_000);
    assert.equal(tryAcquire(db, 'nueva'), true);
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('tryAcquire treats a briefly locked db as "not acquired", never throws', async () => {
  const repo = await makeRepo();
  try {
    const common = await findCommonDir(repo.dir);
    const holder = openDb(common);
    const contender = openDb(common);
    contender.exec('PRAGMA busy_timeout = 0'); // make contention immediate
    holder.exec('BEGIN IMMEDIATE'); // someone else is mid-transaction
    try {
      assert.equal(tryAcquire(contender, 'impaciente'), false);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
      contender.close();
    }
  } finally {
    await repo.cleanup();
  }
});
