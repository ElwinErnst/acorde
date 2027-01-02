import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { makeRepo, acorde, writeAndCommit, gitIn } from './helpers/fixtures.ts';
import { newTaskId } from '../src/commands/start.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb } from '../src/db.ts';

test('start creates branch, worktree and task row based on main', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const r = await acorde(
      ['start', 'cambiar el precio base', '--touches', 'src/**', '--json'],
      { cwd: repo.dir },
    );
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.task_id.length > 4);
    assert.equal(out.branch, `acorde/${out.task_id}`);
    assert.ok(existsSync(out.worktree_path));
    const wtHead = (await gitIn(out.worktree_path)(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    assert.equal(wtHead, out.branch);
    assert.equal(out.base_commit, (await repo.git(['rev-parse', 'main'])).trim());

    const db = openDb(await findCommonDir(repo.dir));
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(out.task_id) as {
      status: string;
      base_commit: string;
    };
    assert.equal(task.status, 'active');
    assert.equal(task.base_commit, out.base_commit);
    const touches = db
      .prepare('SELECT glob FROM touches WHERE task_id = ?')
      .all(out.task_id)
      .map((t) => (t as { glob: string }).glob);
    assert.deepEqual(touches, ['src/**']);
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('start captures assumed signatures at base_commit', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const r = await acorde(
      ['start', 'usar price', '--assumes', 'src/contract.ts#price', '--json'],
      { cwd: repo.dir },
    );
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    const db = openDb(await findCommonDir(repo.dir));
    const row = db.prepare('SELECT * FROM assumes WHERE task_id = ?').get(out.task_id) as {
      file: string;
      symbol: string;
      signature_at_start: string;
    };
    assert.equal(row.file, 'src/contract.ts');
    assert.equal(row.symbol, 'price');
    assert.ok(row.signature_at_start.length > 0);
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('start with a nonexistent assumed symbol fails without creating anything', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const r = await acorde(
      ['start', 'usar fantasma', '--assumes', 'src/contract.ts#noExiste'],
      { cwd: repo.dir },
    );
    assert.equal(r.code, 1);
    assert.match(r.stderr, /noExiste/);
    const db = openDb(await findCommonDir(repo.dir));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get()!.n, 0);
    db.close();
    assert.equal((await repo.git(['worktree', 'list'])).trim().split('\n').length, 1);
  } finally {
    await repo.cleanup();
  }
});

test('start run from inside another task worktree still bases on main', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = JSON.parse(
      (await acorde(['start', 'tarea uno', '--json'], { cwd: repo.dir })).stdout,
    );
    // move t1's HEAD away from main
    await writeAndCommit(t1.worktree_path, 'src/extra.ts', 'export const x = 1;\n', 'feat: extra');
    const mainHead = (await repo.git(['rev-parse', 'main'])).trim();

    const t2 = JSON.parse(
      (await acorde(['start', 'tarea dos', '--json'], { cwd: t1.worktree_path })).stdout,
    );
    assert.equal(t2.base_commit, mainHead);
    assert.notEqual(t2.base_commit, (await gitIn(t1.worktree_path)(['rev-parse', 'HEAD'])).trim());
  } finally {
    await repo.cleanup();
  }
});

test('start without intent fails with usage error', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const r = await acorde(['start'], { cwd: repo.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /intent/);
  } finally {
    await repo.cleanup();
  }
});

test('newTaskId regenerates until the id is free', () => {
  const seen: string[] = [];
  const id = newTaskId('misma intencion repetida', (cand: string) => {
    seen.push(cand);
    return seen.length <= 2; // first two candidates are "taken"
  });
  assert.equal(seen.length, 3);
  assert.equal(id, seen[2]);
  assert.match(id, /^misma-intencion-repetida-[0-9a-f]{4}$/);
});

test('start resolves a relative --path so status from another cwd sees the diff', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    // start from a subdirectory with a relative --path: the stored worktree_path
    // must be absolute, or status/check run from any other cwd see an empty diff
    const r = await acorde(['start', 'ruta relativa', '--path', 'wt-rel', '--json'], {
      cwd: join(repo.dir, 'src'),
    });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(isAbsolute(out.worktree_path), `worktree_path not absolute: ${out.worktree_path}`);
    assert.ok(existsSync(out.worktree_path));
    await writeAndCommit(out.worktree_path, 'src/rel.ts', 'export const r = 1;\n', 'feat: rel');

    const s = await acorde(['status', '--json'], { cwd: repo.dir });
    assert.equal(s.code, 0, s.stderr);
    const task = (
      JSON.parse(s.stdout).tasks as Array<{ id: string; changed_files: string[] }>
    ).find((t) => t.id === out.task_id)!;
    assert.deepEqual(task.changed_files, ['src/rel.ts']);
  } finally {
    await repo.cleanup();
  }
});

test('start rejects an assumed symbol whose kind yields no signature (namespace)', async () => {
  // enums sign since the S11 capturer change; a pure namespace still does not
  const repo = await makeRepo();
  try {
    await writeAndCommit(
      repo.dir,
      'src/ns.ts',
      'export namespace Helpers { export const x = 1; }\n',
      'feat: ns',
    );
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const r = await acorde(['start', 'usar helpers', '--assumes', 'src/ns.ts#Helpers'], {
      cwd: repo.dir,
    });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Helpers/);
    const db = openDb(await findCommonDir(repo.dir));
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n, 0);
    db.close();
  } finally {
    await repo.cleanup();
  }
});
