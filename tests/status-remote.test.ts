import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo, gitIn, acorde } from './helpers/fixtures.ts';
import { fetchRef, makePayloadCommit, publishRef } from '../src/remote.ts';

const execFileP = promisify(execFile);

interface World {
  bare: string;
  aDir: string;
  bDir: string;
  aGit: (args: string[]) => Promise<string>;
  bGit: (args: string[]) => Promise<string>;
  cleanup: () => Promise<void>;
}

// one bare file "remote" + two clones, the same topology sync/remote tests use:
// A is the original repo (origin -> bare), B is an independent clone of bare
async function makeWorld(): Promise<World> {
  const a = await makeRepo();
  const bare = await mkdtemp(join(tmpdir(), 'acorde-status-remote-bare-'));
  await execFileP('git', ['init', '--bare', '-b', 'main', bare]);
  await a.git(['remote', 'add', 'origin', bare]);
  await a.git(['push', 'origin', 'main']);
  const bParent = await mkdtemp(join(tmpdir(), 'acorde-status-remote-b-'));
  const bDir = join(bParent, 'clone');
  await execFileP('git', ['clone', bare, bDir]);
  const bGit = gitIn(bDir);
  await bGit(['config', 'user.email', 'test@example.com']);
  await bGit(['config', 'user.name', 'Test']);
  const cleanup = async (): Promise<void> => {
    await a.cleanup();
    await rm(bare, { recursive: true, force: true });
    await rm(bParent, { recursive: true, force: true });
  };
  return { bare, aDir: a.dir, bDir, aGit: a.git, bGit, cleanup };
}

// publish a task registry ref (refs/acorde/tasks/<id>) from `cwd`, the way the
// registry does: empty-tree commit whose message body is the task.json payload
async function plantTaskRef(
  cwd: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const ref = `refs/acorde/tasks/${payload.task_id as string}`;
  const sha = await makePayloadCommit({ cwd, json: JSON.stringify(payload) });
  // CAS against whatever is there (start may already have published own refs)
  const expected = await fetchRef({ cwd, remote: 'origin', ref });
  const pushed = await publishRef({ cwd, remote: 'origin', ref, sha, expected });
  assert.equal(pushed, 'ok');
}

const FOREIGN = {
  task_id: 'b-remote-1',
  intent: 'remote work from machine B',
  branch: 'acorde/b-remote-1',
  status: 'active',
  base_commit: 'f'.repeat(40),
  agent_id: 'agent-b',
  updated_at: 1767200000000,
  host: 'machine-b',
};

// (a) a task ref planted from the second clone shows up in remote_tasks with the
// payload fields verbatim (json), and as a human section (id — intent — status — host)
test('status with remote: foreign task ref appears in remote_tasks (json + human)', async () => {
  const w = await makeWorld();
  try {
    assert.equal(
      (await acorde(['init', '--test-command', 'true', '--remote', 'origin'], { cwd: w.aDir }))
        .code,
      0,
    );

    // before anything is published: tolerated, empty remote_tasks, no error
    const empty = JSON.parse((await acorde(['status', '--json'], { cwd: w.aDir })).stdout);
    assert.deepEqual(empty.remote_tasks, []);
    assert.equal('remote_error' in empty, false);

    await plantTaskRef(w.bDir, FOREIGN);

    const r = await acorde(['status', '--json'], { cwd: w.aDir });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.tasks, []); // local shape untouched
    assert.deepEqual(out.remote_tasks, [FOREIGN]); // payload fields verbatim
    assert.equal('remote_error' in out, false);

    const human = await acorde(['status'], { cwd: w.aDir });
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /remote tasks \(origin\):/);
    assert.match(human.stdout, /b-remote-1 — remote work from machine B — active — machine-b/);
  } finally {
    await w.cleanup();
  }
});

// (b) a task this machine owns (present in the local DB) is never duplicated
// into remote_tasks even when its registry ref exists on the remote
test('status with remote: own local task is not duplicated in remote_tasks', async () => {
  const w = await makeWorld();
  try {
    assert.equal(
      (await acorde(['init', '--test-command', 'true', '--remote', 'origin'], { cwd: w.aDir }))
        .code,
      0,
    );
    const own = JSON.parse(
      (await acorde(['start', 'local task', '--json'], { cwd: w.aDir })).stdout,
    );
    // its registry ref exists on the remote (what start/sync publish)
    await plantTaskRef(w.aDir, {
      task_id: own.task_id,
      intent: 'local task',
      branch: own.branch,
      status: 'active',
      base_commit: 'a'.repeat(40),
      updated_at: 1767200000001,
      host: 'machine-a',
    });
    await plantTaskRef(w.bDir, FOREIGN);

    const out = JSON.parse((await acorde(['status', '--json'], { cwd: w.aDir })).stdout);
    assert.equal(out.tasks.length, 1);
    assert.equal(out.tasks[0].id, own.task_id);
    assert.deepEqual(
      out.remote_tasks.map((t: { task_id: string }) => t.task_id),
      ['b-remote-1'],
    );
  } finally {
    await w.cleanup();
  }
});

// (c) unreachable remote: degrade to local-only, additive remote_error, exit 0
test('status with unreachable remote degrades to local-only with remote_error', async () => {
  const w = await makeWorld();
  try {
    assert.equal(
      (await acorde(['init', '--test-command', 'true', '--remote', 'origin'], { cwd: w.aDir }))
        .code,
      0,
    );
    const own = JSON.parse(
      (await acorde(['start', 'still here', '--json'], { cwd: w.aDir })).stdout,
    );
    await w.aGit(['remote', 'set-url', 'origin', join(tmpdir(), 'acorde-no-such-remote')]);

    const r = await acorde(['status', '--json'], { cwd: w.aDir });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.tasks.length, 1); // local tasks intact
    assert.equal(out.tasks[0].id, own.task_id);
    assert.deepEqual(out.remote_tasks, []);
    assert.equal(typeof out.remote_error, 'string');
    assert.ok(out.remote_error.length > 0);

    const human = await acorde(['status'], { cwd: w.aDir });
    assert.equal(human.code, 0);
    assert.match(human.stdout, /still here/); // local section intact
    assert.match(human.stdout, /remote origin: unavailable — showing local tasks only/);
  } finally {
    await w.cleanup();
  }
});

// (d) without remote configured the output carries no remote keys and no remote
// human section — the byte-identity with v0.2 is additionally pinned by the
// differential check against the base commit
test('status without remote: no remote_tasks/remote_error keys, no remote human section', async () => {
  const repo = await makeRepo();
  try {
    assert.equal((await acorde(['init', '--test-command', 'true'], { cwd: repo.dir })).code, 0);
    await acorde(['start', 'solo local', '--touches', 'src/a.ts'], { cwd: repo.dir });

    const r = await acorde(['status', '--json'], { cwd: repo.dir });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(out).sort(), ['code', 'ok', 'tasks']);

    const human = await acorde(['status'], { cwd: repo.dir });
    assert.equal(human.code, 0);
    assert.doesNotMatch(human.stdout, /remote/);
  } finally {
    await repo.cleanup();
  }
});
