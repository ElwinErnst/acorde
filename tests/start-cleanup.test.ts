import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeRepo, acorde } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb } from '../src/db.ts';

test('start removes the created branch when git worktree add fails', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    // a non-empty directory at the worktree path makes `git worktree add` fail
    const blocked = join(repo.dir, 'blocked-wt');
    await mkdir(blocked);
    await writeFile(join(blocked, 'occupied.txt'), 'in the way\n');
    const r = await acorde(['start', 'tarea bloqueada', '--path', blocked], { cwd: repo.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /blocked-wt/);
    // the branch created before the failure must be gone
    assert.equal((await repo.git(['branch', '--list', 'acorde/*'])).trim(), '');
    const db = openDb(await findCommonDir(repo.dir));
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n, 0);
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('start removes branch and worktree when the task INSERT fails', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    // a BEFORE INSERT trigger forces the INSERT to fail after branch + worktree exist
    const db = openDb(await findCommonDir(repo.dir));
    db.exec(
      "CREATE TRIGGER force_insert_failure BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'forced insert failure'); END",
    );
    db.close();
    const r = await acorde(['start', 'tarea abortada'], { cwd: repo.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /forced insert failure/);
    assert.equal((await repo.git(['branch', '--list', 'acorde/*'])).trim(), '');
    // only the main checkout remains — the half-added worktree was removed
    assert.equal((await repo.git(['worktree', 'list'])).trim().split('\n').length, 1);
  } finally {
    await repo.cleanup();
  }
});
