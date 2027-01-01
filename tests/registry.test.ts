import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo, gitIn, acorde } from './helpers/fixtures.ts';
import { fetchRef, readRefPayload, makePayloadCommit } from '../src/remote.ts';
import { buildTaskJson, publishTask, taskRef } from '../src/commands/registry.ts';
import { runStart } from '../src/commands/start.ts';
import { runSync } from '../src/commands/sync.ts';

const execFileP = promisify(execFile);

interface World {
  bare: string;
  aDir: string;
  bDir: string;
  aGit: (args: string[]) => Promise<string>;
  bGit: (args: string[]) => Promise<string>;
  cleanup: () => Promise<void>;
}

// one bare file "remote" + two clones (the sync.test.ts topology); A is acorde-
// initialized, with or without `--remote origin` (the v0.3 opt-in under test)
async function makeWorld(opts: { remote: boolean }): Promise<World> {
  const a = await makeRepo();
  const bare = await mkdtemp(join(tmpdir(), 'acorde-registry-bare-'));
  await execFileP('git', ['init', '--bare', '-b', 'main', bare]);
  await a.git(['remote', 'add', 'origin', bare]);
  await a.git(['push', 'origin', 'main']);
  const bParent = await mkdtemp(join(tmpdir(), 'acorde-registry-b-'));
  const bDir = join(bParent, 'clone');
  await execFileP('git', ['clone', bare, bDir]);
  const bGit = gitIn(bDir);
  await bGit(['config', 'user.email', 'test@example.com']);
  await bGit(['config', 'user.name', 'Test']);
  const initArgs = ['init', '--test-command', 'true', ...(opts.remote ? ['--remote', 'origin'] : [])];
  assert.equal((await acorde(initArgs, { cwd: a.dir })).code, 0);
  const cleanup = async (): Promise<void> => {
    await a.cleanup();
    await rm(bare, { recursive: true, force: true });
    await rm(bParent, { recursive: true, force: true });
  };
  return { bare, aDir: a.dir, bDir, aGit: a.git, bGit, cleanup };
}

async function bareTaskRefs(bare: string): Promise<string[]> {
  const { stdout } = await execFileP('git', [
    '--git-dir',
    bare,
    'for-each-ref',
    '--format=%(refname)',
    'refs/acorde/tasks/',
  ]);
  return stdout.split('\n').filter(Boolean);
}

// ---------------------------------------------------------------------------
// buildTaskJson: contract schema — optional keys ABSENT (not null), host = os.hostname()
// ---------------------------------------------------------------------------
test('buildTaskJson: required keys present, optional keys absent when null, host is os.hostname()', () => {
  const json = buildTaskJson({
    id: 't-1',
    intent: 'do a thing',
    branch: 'acorde/t-1',
    status: 'active',
    base_commit: 'abc1234',
    agent_id: null,
    parent_task_id: null,
    updated_at: 1700000000000,
  });
  const obj = JSON.parse(json) as Record<string, unknown>;
  assert.deepEqual(obj, {
    task_id: 't-1',
    intent: 'do a thing',
    branch: 'acorde/t-1',
    status: 'active',
    base_commit: 'abc1234',
    updated_at: 1700000000000,
    host: hostname(),
  });
  assert.ok(!('agent_id' in obj), 'agent_id must be absent, not null');
  assert.ok(!('parent_task_id' in obj), 'parent_task_id must be absent, not null');

  const withOptional = JSON.parse(
    buildTaskJson({
      id: 't-2',
      intent: 'x',
      branch: 'acorde/t-2',
      status: 'landed',
      base_commit: 'def5678',
      agent_id: 'bot-1',
      parent_task_id: 't-1',
      updated_at: 1,
    }),
  ) as Record<string, unknown>;
  assert.equal(withOptional.agent_id, 'bot-1');
  assert.equal(withOptional.parent_task_id, 't-1');
});

// ---------------------------------------------------------------------------
// start with remote: publishes refs/acorde/tasks/<id>, readable from another clone
// ---------------------------------------------------------------------------
test('start with remote publishes a readable task.json to refs/acorde/tasks/<task_id>', async () => {
  const w = await makeWorld({ remote: true });
  try {
    const r = await runStart(['wire the widget', '--agent', 'bot-1'], w.aDir);
    assert.equal(r.code, 0, r.human);
    assert.equal(r.data.registry_published, true);
    const taskId = r.data.task_id as string;

    // the other machine fetches the ref and reads the payload
    const sha = await fetchRef({ cwd: w.bDir, remote: 'origin', ref: taskRef(taskId) });
    assert.ok(sha, `remote has no ${taskRef(taskId)}`);
    const payload = await readRefPayload({ cwd: w.bDir, sha: sha as string });
    assert.equal(payload.task_id, taskId);
    assert.equal(payload.intent, 'wire the widget');
    assert.equal(payload.branch, `acorde/${taskId}`);
    assert.equal(payload.status, 'active');
    assert.equal(payload.base_commit, r.data.base_commit);
    assert.equal(payload.agent_id, 'bot-1');
    assert.equal(typeof payload.updated_at, 'number');
    assert.equal(payload.host, hostname());
    assert.ok(!('parent_task_id' in payload), 'absent optional key must not be serialized');
  } finally {
    await w.cleanup();
  }
});

// ---------------------------------------------------------------------------
// start without remote: byte-identical v0.2 behavior — no refs pushed, no new keys
// ---------------------------------------------------------------------------
test('start without remote pushes no task refs and keeps the v0.2 output shape', async () => {
  const w = await makeWorld({ remote: false });
  try {
    const r = await acorde(['start', 'plain task', '--json'], { cwd: w.aDir });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.ok(!('registry_published' in out), `unexpected registry_published in ${r.stdout}`);
    assert.deepEqual(
      Object.keys(out).sort(),
      ['base_commit', 'branch', 'code', 'ok', 'task_id', 'warnings', 'worktree_path'].sort(),
    );
    assert.deepEqual(await bareTaskRefs(w.bare), [], 'no task refs may reach the remote');

    // human output carries no registry/remote lines either
    const direct = await runStart(['another plain task'], w.aDir);
    assert.equal(direct.code, 0);
    assert.ok(!('registry_published' in direct.data));
    assert.doesNotMatch(direct.human, /registry|remote|publish/i);
  } finally {
    await w.cleanup();
  }
});

// ---------------------------------------------------------------------------
// publish failure must NOT fail start: warn + registry_published: false
// ---------------------------------------------------------------------------
test('start with a broken remote still succeeds: warns and reports registry_published false', async () => {
  const w = await makeWorld({ remote: true });
  try {
    await w.aGit(['remote', 'set-url', 'origin', join(w.bare, 'nonexistent-repo')]);

    const r = await runStart(['survive the outage'], w.aDir);
    assert.equal(r.code, 0, r.human);
    assert.equal(r.data.registry_published, false);
    assert.match(r.human, /warning: could not publish/);
    // the task itself was fully created
    assert.ok(typeof r.data.task_id === 'string');
    assert.ok(existsSync(r.data.worktree_path as string), 'worktree must exist despite publish failure');
    assert.deepEqual(await bareTaskRefs(w.bare), []);
  } finally {
    await w.cleanup();
  }
});

// ---------------------------------------------------------------------------
// sync with remote: pushes own active/landed task refs, fetches all foreign ones
// ---------------------------------------------------------------------------
test('sync pushes own task refs and fetches foreign refs/acorde/tasks/*', async () => {
  const w = await makeWorld({ remote: true });
  try {
    // A has an active task the remote never saw (publish failed during the outage)
    await w.aGit(['remote', 'set-url', 'origin', join(w.bare, 'nonexistent-repo')]);
    const started = await runStart(['offline start'], w.aDir);
    assert.equal(started.code, 0);
    assert.equal(started.data.registry_published, false);
    await w.aGit(['remote', 'set-url', 'origin', w.bare]);
    const aTaskId = started.data.task_id as string;

    // a second machine planted its own task ref
    const foreign = {
      task_id: 'foreign-1',
      intent: 'planted from B',
      branch: 'acorde/foreign-1',
      status: 'active',
      base_commit: 'feedc0ffee',
      updated_at: Date.now(),
      host: 'machine-b',
    };
    const foreignSha = await makePayloadCommit({ cwd: w.bDir, json: JSON.stringify(foreign) });
    await w.bGit(['push', 'origin', `+${foreignSha}:${taskRef('foreign-1')}`]);

    const r = await runSync([], w.aDir);
    assert.equal(r.code, 0, r.human);
    assert.equal(r.data.task_refs_fetched, 1, 'only the foreign ref existed at fetch time');
    assert.equal(r.data.task_refs_pushed, 1, 'one own active task to push');
    assert.match(r.human, /task refs/);

    // own ref reached the remote…
    assert.deepEqual(
      (await bareTaskRefs(w.bare)).sort(),
      [taskRef(aTaskId), taskRef('foreign-1')].sort(),
    );
    // …and the foreign ref is now local and readable
    const localForeign = (await w.aGit(['rev-parse', taskRef('foreign-1')])).trim();
    assert.equal(localForeign, foreignSha);
    const read = await readRefPayload({ cwd: w.aDir, sha: localForeign });
    assert.deepEqual(read, foreign);

    // a second sync now sees both refs on the remote (local view mirrors it)
    const r2 = await runSync([], w.aDir);
    assert.equal(r2.code, 0, r2.human);
    assert.equal(r2.data.task_refs_fetched, 2);
    assert.equal(r2.data.task_refs_pushed, 1);
  } finally {
    await w.cleanup();
  }
});

// publishTask is the single entry point land-time publishing will reuse:
// plain force push of OWN task ref (single-writer-per-task invariant)
test('publishTask force-pushes an updated payload over an existing task ref', async () => {
  const w = await makeWorld({ remote: true });
  try {
    const task = {
      id: 't-own',
      intent: 'own it',
      branch: 'acorde/t-own',
      status: 'active',
      base_commit: 'abc1234',
      agent_id: null,
      parent_task_id: null,
      updated_at: 1,
    };
    const s1 = await publishTask({ cwd: w.aDir, remote: 'origin', task });
    const s2 = await publishTask({
      cwd: w.aDir,
      remote: 'origin',
      task: { ...task, status: 'landed', updated_at: 2 },
    });
    assert.notEqual(s1, s2);
    const remoteSha = await fetchRef({ cwd: w.aDir, remote: 'origin', ref: taskRef('t-own') });
    assert.equal(remoteSha, s2, 'second publish must replace the first (own ref, force)');
    const payload = await readRefPayload({ cwd: w.aDir, sha: s2 });
    assert.equal(payload.status, 'landed');
  } finally {
    await w.cleanup();
  }
});

// ---------------------------------------------------------------------------
// sync without remote config: data shape byte-identical to v0.2
// ---------------------------------------------------------------------------
test('sync without configured remote keeps the exact v0.2 data shape (no task ref fields)', async () => {
  const w = await makeWorld({ remote: false });
  try {
    const r = await runSync([], w.aDir);
    assert.equal(r.code, 0, r.human);
    assert.deepEqual(r.data, { remote: 'origin', fetched: false, merged: false, pushed: false });
    assert.deepEqual(await bareTaskRefs(w.bare), []);
  } finally {
    await w.cleanup();
  }
});
