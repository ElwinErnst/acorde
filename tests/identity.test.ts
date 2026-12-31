import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, acorde, writeAndCommit } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb } from '../src/db.ts';

async function startTask(repoDir: string, intent: string, extra: string[] = []) {
  const r = await acorde(['start', intent, '--json', ...extra], { cwd: repoDir });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout) as { task_id: string; worktree_path: string; branch: string };
}

test('start --agent and --parent-task persist agent_id and parent_task_id', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const parent = await startTask(repo.dir, 'tarea madre');
    const child = await startTask(repo.dir, 'tarea hija', [
      '--agent',
      'claude-sub-1',
      '--parent-task',
      parent.task_id,
    ]);

    const db = openDb(await findCommonDir(repo.dir));
    const row = db
      .prepare('SELECT agent_id, parent_task_id FROM tasks WHERE id = ?')
      .get(child.task_id) as { agent_id: string | null; parent_task_id: string | null };
    assert.equal(row.agent_id, 'claude-sub-1');
    assert.equal(row.parent_task_id, parent.task_id);
    // the parent task itself got neither
    const parentRow = db
      .prepare('SELECT agent_id, parent_task_id FROM tasks WHERE id = ?')
      .get(parent.task_id) as { agent_id: string | null; parent_task_id: string | null };
    assert.equal(parentRow.agent_id, null);
    assert.equal(parentRow.parent_task_id, null);
    db.close();
  } finally {
    await repo.cleanup();
  }
});

test('start --parent-task with an unknown task id fails as a usage error (code 1)', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const r = await acorde(['start', 'huerfana', '--json', '--parent-task', 'no-such-task'], {
      cwd: repo.dir,
    });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.match(String(out.error), /no-such-task/);
    // no branch or worktree was created for the rejected start
    const branches = await repo.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/acorde/']);
    assert.equal(branches.trim(), '');
  } finally {
    await repo.cleanup();
  }
});

test('land writes agent_id and parent_task_id into the notes payload', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const parent = await startTask(repo.dir, 'tarea madre');
    const child = await startTask(repo.dir, 'tarea hija', [
      '--agent',
      'claude-sub-1',
      '--parent-task',
      parent.task_id,
    ]);
    await writeAndCommit(child.worktree_path, 'src/h.ts', 'export const h = 1;\n', 'feat: h');

    const r = await acorde(['land', '--json'], { cwd: child.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const newMain = (await repo.git(['rev-parse', 'main'])).trim();
    const note = JSON.parse(await repo.git(['notes', '--ref', 'refs/notes/acorde', 'show', newMain]));
    assert.equal(note.agent_id, 'claude-sub-1');
    assert.equal(note.parent_task_id, parent.task_id);
  } finally {
    await repo.cleanup();
  }
});

test('land adds Acorde-Agent and Acorde-Parent-Task trailers on the merge commit', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const parent = await startTask(repo.dir, 'tarea madre');
    const child = await startTask(repo.dir, 'tarea hija', [
      '--agent',
      'claude-sub-1',
      '--parent-task',
      parent.task_id,
    ]);
    await writeAndCommit(child.worktree_path, 'src/h.ts', 'export const h = 1;\n', 'feat: h');

    const r = await acorde(['land', '--json'], { cwd: child.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const msg = await repo.git(['log', '-1', '--format=%B', 'main']);
    assert.match(msg, /^Acorde-Agent: claude-sub-1$/m);
    assert.match(msg, new RegExp(`^Acorde-Parent-Task: ${parent.task_id}$`, 'm'));
    // git itself must parse them as trailers
    const trailers = await repo.git(['log', '-1', '--format=%(trailers:key=Acorde-Agent,valueonly)', 'main']);
    assert.equal(trailers.trim(), 'claude-sub-1');
  } finally {
    await repo.cleanup();
  }
});

test('status and status --json surface agent and parent task when present', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const parent = await startTask(repo.dir, 'tarea madre');
    const child = await startTask(repo.dir, 'tarea hija', [
      '--agent',
      'claude-sub-1',
      '--parent-task',
      parent.task_id,
    ]);

    const rj = await acorde(['status', '--json'], { cwd: repo.dir });
    assert.equal(rj.code, 0, rj.stdout + rj.stderr);
    const out = JSON.parse(rj.stdout);
    const childTask = out.tasks.find((t: { id: string }) => t.id === child.task_id);
    assert.equal(childTask.agent_id, 'claude-sub-1');
    assert.equal(childTask.parent_task_id, parent.task_id);
    const parentTask = out.tasks.find((t: { id: string }) => t.id === parent.task_id);
    assert.ok(!('agent_id' in parentTask));
    assert.ok(!('parent_task_id' in parentTask));

    const rh = await acorde(['status'], { cwd: repo.dir });
    assert.equal(rh.code, 0, rh.stdout + rh.stderr);
    assert.match(rh.stdout, /agent: claude-sub-1/);
    assert.match(rh.stdout, new RegExp(`parent-task: ${parent.task_id}`));
  } finally {
    await repo.cleanup();
  }
});

test('without the new flags the notes payload, trailers and status stay unchanged', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t = await startTask(repo.dir, 'sin identidad');
    await writeAndCommit(t.worktree_path, 'src/h.ts', 'export const h = 1;\n', 'feat: h');

    const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const newMain = (await repo.git(['rev-parse', 'main'])).trim();
    const note = JSON.parse(await repo.git(['notes', '--ref', 'refs/notes/acorde', 'show', newMain]));
    assert.ok(!('agent_id' in note)); // key absent, not null
    assert.ok(!('parent_task_id' in note));
    const msg = await repo.git(['log', '-1', '--format=%B', 'main']);
    assert.equal(msg.trim(), `acorde: land ${t.task_id}: sin identidad`);
    assert.ok(!msg.includes('Acorde-Agent'));
    assert.ok(!msg.includes('Acorde-Parent-Task'));

    const t2 = await startTask(repo.dir, 'otra sin identidad');
    const rj = await acorde(['status', '--json'], { cwd: repo.dir });
    const out = JSON.parse(rj.stdout);
    const task2 = out.tasks.find((x: { id: string }) => x.id === t2.task_id);
    assert.ok(!('agent_id' in task2));
    assert.ok(!('parent_task_id' in task2));
    const rh = await acorde(['status'], { cwd: repo.dir });
    assert.ok(!rh.stdout.includes('agent:'));
    assert.ok(!rh.stdout.includes('parent-task:'));
  } finally {
    await repo.cleanup();
  }
});

test('openDb migrates an existing database created without the identity columns', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const commonDir = await findCommonDir(repo.dir);
    // simulate a pre-v0.2 database: drop the new columns if present
    const db0 = openDb(commonDir);
    const cols = (db0.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    for (const col of ['agent_id', 'parent_task_id']) {
      if (cols.includes(col)) db0.exec(`ALTER TABLE tasks DROP COLUMN ${col}`);
    }
    db0.close();

    // reopening must add them back additively and start must work against it
    const db1 = openDb(commonDir);
    const after = (db1.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    assert.ok(after.includes('agent_id'));
    assert.ok(after.includes('parent_task_id'));
    db1.close();
    const t = await startTask(repo.dir, 'sobre db migrada', ['--agent', 'a1']);
    const db2 = openDb(commonDir);
    const row = db2.prepare('SELECT agent_id FROM tasks WHERE id = ?').get(t.task_id) as {
      agent_id: string | null;
    };
    assert.equal(row.agent_id, 'a1');
    db2.close();
  } finally {
    await repo.cleanup();
  }
});
