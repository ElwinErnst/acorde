import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { makeRepo } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb, getMeta, setMeta } from '../src/db.ts';
import { UsageError } from '../src/errors.ts';

test('openDb creates full schema with free lock row and is idempotent', async () => {
  const repo = await makeRepo();
  try {
    const common = await findCommonDir(repo.dir);
    const db = openDb(common);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => (r as { name: string }).name);
    for (const t of ['assumes', 'land_lock', 'land_queue', 'meta', 'tasks', 'touches']) {
      assert.ok(tables.includes(t), `missing table ${t}`);
    }
    const lock = db.prepare('SELECT holder_pid FROM land_lock WHERE id = 1').get() as {
      holder_pid: number | null;
    };
    assert.equal(lock.holder_pid, null);
    assert.equal(getMeta(db, 'schema_version'), '1');
    db.close();
    const db2 = openDb(common); // second open must not fail
    db2.close();
  } finally {
    await repo.cleanup();
  }
});

test('state is shared between worktrees via the git common dir', async () => {
  const repo = await makeRepo();
  const wt = `${repo.dir}-wt`;
  try {
    await repo.git(['worktree', 'add', wt, '-b', 'wt-branch']);
    const c1 = await findCommonDir(repo.dir);
    const c2 = await findCommonDir(wt);
    assert.equal(c1, c2);
    const db1 = openDb(c1);
    setMeta(db1, 'probe', 'hola');
    db1.close();
    const db2 = openDb(c2);
    assert.equal(getMeta(db2, 'probe'), 'hola');
    db2.close();
  } finally {
    await rm(wt, { recursive: true, force: true });
    await repo.cleanup();
  }
});

test('findCommonDir outside a repo rejects with UsageError', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acorde-norepo-'));
  try {
    await assert.rejects(findCommonDir(dir), (e: unknown) => e instanceof UsageError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
