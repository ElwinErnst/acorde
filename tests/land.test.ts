import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeRepo, acorde, writeAndCommit } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb } from '../src/db.ts';
import { git, GitError } from '../src/git.ts';

async function startTask(repoDir: string, intent: string, extra: string[] = []) {
  const r = await acorde(['start', intent, '--json', ...extra], { cwd: repoDir });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout) as { task_id: string; worktree_path: string; branch: string };
}

test('land merges no-ff, runs tests, advances main and records a note', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t = await startTask(repo.dir, 'agregar helper');
    await writeAndCommit(t.worktree_path, 'src/helper.ts', 'export const h = 1;\n', 'feat: helper');
    const oldMain = (await repo.git(['rev-parse', 'main'])).trim();

    const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.old_main, oldMain);

    const newMain = (await repo.git(['rev-parse', 'main'])).trim();
    assert.equal(newMain, out.new_main);
    const parents = (await repo.git(['rev-list', '--parents', '-1', 'main'])).trim().split(' ');
    assert.equal(parents.length, 3); // merge commit with 2 parents
    const note = await repo.git(['notes', '--ref', 'refs/notes/acorde', 'show', newMain]);
    assert.match(note, /agregar helper/);

    const db = openDb(await findCommonDir(repo.dir));
    const task = db.prepare('SELECT status FROM tasks WHERE id = ?').get(t.task_id) as {
      status: string;
    };
    assert.equal(task.status, 'landed');
    const q = db.prepare('SELECT status FROM land_queue WHERE task_id = ?').get(t.task_id) as {
      status: string;
    };
    assert.equal(q.status, 'done');
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('land with failing tests leaves main intact, reports tail and releases the lock', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'echo boom-de-tests && exit 1'], { cwd: repo.dir });
    const t = await startTask(repo.dir, 'romper tests');
    await writeAndCommit(t.worktree_path, 'src/helper.ts', 'export const h = 1;\n', 'feat: helper');
    const mainBefore = (await repo.git(['rev-parse', 'main'])).trim();

    const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 4);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.match(String(out.test_output_tail), /boom-de-tests/);
    assert.equal((await repo.git(['rev-parse', 'main'])).trim(), mainBefore);

    const db = openDb(await findCommonDir(repo.dir));
    const lock = db.prepare('SELECT holder_pid FROM land_lock WHERE id = 1').get() as {
      holder_pid: number | null;
    };
    assert.equal(lock.holder_pid, null);
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('land with a real line conflict fails with code 1, main intact, no temp worktrees', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'cambiar tasa a 30');
    const t2 = await startTask(repo.dir, 'cambiar tasa a 40');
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
    assert.equal((await acorde(['land', '--json'], { cwd: t1.worktree_path })).code, 0);

    const mainBefore = (await repo.git(['rev-parse', 'main'])).trim();
    const r = await acorde(['land', '--json'], { cwd: t2.worktree_path });
    assert.equal(r.code, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.reason, 'merge_conflict');
    assert.equal((await repo.git(['rev-parse', 'main'])).trim(), mainBefore);
    assert.ok(!(await repo.git(['worktree', 'list'])).includes('acorde-land-'));
  } finally {
    await repo.cleanup();
  }
});

test('update-ref CAS fails when the expected old value is stale', async () => {
  const repo = await makeRepo();
  try {
    const head = (await repo.git(['rev-parse', 'HEAD'])).trim();
    await writeAndCommit(repo.dir, 'src/x.ts', 'export const x = 1;\n', 'feat: x');
    const newHead = (await repo.git(['rev-parse', 'HEAD'])).trim();
    // expected old value = head, but main already moved to newHead → CAS must fail
    await assert.rejects(
      git(['update-ref', 'refs/heads/main', head, head], { cwd: repo.dir }),
      (e: unknown) => e instanceof GitError,
    );
    assert.equal((await repo.git(['rev-parse', 'main'])).trim(), newHead);
  } finally {
    await repo.cleanup();
  }
});

test('e2e code 5: test_command advances main mid-land → main_moved, merge not applied', async () => {
  const repo = await makeRepo();
  try {
    // the test command itself moves main while land runs: the final CAS must fail
    await acorde(
      ['init', '--test-command', `git -C ${repo.dir} commit --allow-empty -m moved-by-tests`],
      { cwd: repo.dir },
    );
    const t = await startTask(repo.dir, 'perder la carrera');
    await writeAndCommit(t.worktree_path, 'src/m.ts', 'export const m = 1;\n', 'feat: m');
    const oldMain = (await repo.git(['rev-parse', 'main'])).trim();

    const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 5, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.reason, 'main_moved');
    assert.equal(out.expected_main, oldMain);
    // main is the empty commit made by the test command, never the merge
    const mainNow = (await repo.git(['rev-parse', 'main'])).trim();
    assert.notEqual(mainNow, oldMain);
    const parents = (await repo.git(['rev-list', '--parents', '-1', 'main'])).trim().split(' ');
    assert.equal(parents.length, 2); // ordinary commit, not a merge
    // lock released so a retry can run
    const db = openDb(await findCommonDir(repo.dir));
    const lock = db.prepare('SELECT holder_pid FROM land_lock WHERE id = 1').get() as {
      holder_pid: number | null;
    };
    assert.equal(lock.holder_pid, null);
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('a non-CAS update-ref failure is code 1 with detail, never labeled main_moved', async () => {
  const repo = await makeRepo();
  try {
    // a leftover ref lock makes update-ref fail while main has NOT moved
    await acorde(
      ['init', '--test-command', `touch ${repo.dir}/.git/refs/heads/main.lock`],
      { cwd: repo.dir },
    );
    const t = await startTask(repo.dir, 'fallo ambiental');
    await writeAndCommit(t.worktree_path, 'src/n.ts', 'export const n = 1;\n', 'feat: n');
    const oldMain = (await repo.git(['rev-parse', 'main'])).trim();

    const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.notEqual(out.reason, 'main_moved');
    assert.match(String(out.detail), /lock|File exists/i); // git stderr surfaced
    assert.equal((await repo.git(['rev-parse', 'main'])).trim(), oldMain);
  } finally {
    await repo.cleanup();
  }
});

test('a non-conflict merge failure is code 1 with detail, never labeled merge_conflict', async () => {
  const repo = await makeRepo();
  try {
    // a failing pre-merge-commit hook makes merge fail with zero unmerged entries
    const hooks = join(repo.dir, 'hooks');
    await mkdir(hooks, { recursive: true });
    await writeFile(
      join(hooks, 'pre-merge-commit'),
      '#!/bin/sh\necho "hook refused the merge" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    await repo.git(['config', 'core.hooksPath', hooks]);
    const t = await startTask(repo.dir, 'merge vetado');
    await writeAndCommit(t.worktree_path, 'src/h.ts', 'export const h = 1;\n', 'feat: h');
    const oldMain = (await repo.git(['rev-parse', 'main'])).trim();

    const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.notEqual(out.reason, 'merge_conflict');
    assert.notEqual(out.reason, 'main_moved');
    assert.match(String(out.detail), /hook refused the merge/);
    assert.equal((await repo.git(['rev-parse', 'main'])).trim(), oldMain);
  } finally {
    await repo.cleanup();
  }
});

test('land with nothing to merge reports nothing_to_land and never rewrites notes', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'con contenido');
    await writeAndCommit(t1.worktree_path, 'src/a.ts', 'export const a = 1;\n', 'feat: a');
    assert.equal((await acorde(['land', '--json'], { cwd: t1.worktree_path })).code, 0);
    const mainHead = (await repo.git(['rev-parse', 'main'])).trim();
    const noteBefore = await repo.git(['notes', '--ref', 'refs/notes/acorde', 'show', mainHead]);
    assert.match(noteBefore, /con contenido/);

    const t2 = await startTask(repo.dir, 'vacia'); // zero commits
    const r = await acorde(['land', '--json'], { cwd: t2.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.reason, 'nothing_to_land');
    assert.equal((await repo.git(['rev-parse', 'main'])).trim(), mainHead);
    const noteAfter = await repo.git(['notes', '--ref', 'refs/notes/acorde', 'show', mainHead]);
    assert.equal(noteAfter, noteBefore); // audit trail preserved
  } finally {
    await repo.cleanup();
  }
});
