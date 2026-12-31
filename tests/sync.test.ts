import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo, gitIn, acorde, writeAndCommit } from './helpers/fixtures.ts';
import { runSync } from '../src/commands/sync.ts';
import { UsageError } from '../src/errors.ts';

const execFileP = promisify(execFile);
const NOTES = ['notes', '--ref', 'refs/notes/acorde'];

interface World {
  bare: string;
  aDir: string;
  bDir: string;
  aGit: (args: string[]) => Promise<string>;
  bGit: (args: string[]) => Promise<string>;
  c1: string;
  c2: string;
  cleanup: () => Promise<void>;
}

// one bare "remote" + two acorde-initialized clones (A pushes main, B clones it);
// two commits so each clone can annotate a different one
async function makeWorld(): Promise<World> {
  const a = await makeRepo();
  await writeAndCommit(a.dir, 'src/second.ts', 'export const s = 2;\n', 'feat: second');
  const c1 = (await a.git(['rev-parse', 'HEAD~1'])).trim();
  const c2 = (await a.git(['rev-parse', 'HEAD'])).trim();
  const bare = await mkdtemp(join(tmpdir(), 'acorde-sync-bare-'));
  await execFileP('git', ['init', '--bare', '-b', 'main', bare]);
  await a.git(['remote', 'add', 'origin', bare]);
  await a.git(['push', 'origin', 'main']);
  const bParent = await mkdtemp(join(tmpdir(), 'acorde-sync-b-'));
  const bDir = join(bParent, 'clone');
  await execFileP('git', ['clone', bare, bDir]);
  const bGit = gitIn(bDir);
  await bGit(['config', 'user.email', 'test@example.com']);
  await bGit(['config', 'user.name', 'Test']);
  assert.equal((await acorde(['init', '--test-command', 'true'], { cwd: a.dir })).code, 0);
  assert.equal((await acorde(['init', '--test-command', 'true'], { cwd: bDir })).code, 0);
  const cleanup = async (): Promise<void> => {
    await a.cleanup();
    await rm(bare, { recursive: true, force: true });
    await rm(bParent, { recursive: true, force: true });
  };
  return { bare, aDir: a.dir, bDir, aGit: a.git, bGit, c1, c2, cleanup };
}

async function installPreReceiveHook(bare: string, script: string): Promise<void> {
  const path = join(bare, 'hooks', 'pre-receive');
  await writeFile(path, script);
  await chmod(path, 0o755);
}

// (a) round trip across two machines
test('sync: note created in clone A is readable in clone B after sync on both sides', async () => {
  const w = await makeWorld();
  try {
    const payload = JSON.stringify({ task_id: 'round-trip-1', intent: 'round trip' });
    await w.aGit([...NOTES, 'add', '-m', payload, w.c1]);

    const rA = await runSync([], w.aDir);
    assert.equal(rA.code, 0, rA.human);
    assert.equal(rA.data.pushed, true);
    assert.equal(rA.data.fetched, false); // remote had no notes ref yet

    const rB = await runSync([], w.bDir);
    assert.equal(rB.code, 0, rB.human);
    assert.equal(rB.data.fetched, true);
    assert.equal(rB.data.merged, true);

    const note = await w.bGit([...NOTES, 'show', w.c1]);
    assert.match(note, /round trip/);
    assert.equal(JSON.parse(note).task_id, 'round-trip-1');
  } finally {
    await w.cleanup();
  }
});

// (b) nothing local, nothing remote: a clean no-op with the stable flat data shape
test('sync with no local notes and no remote notes succeeds and reports a no-op', async () => {
  const w = await makeWorld();
  try {
    const r = await runSync([], w.bDir);
    assert.equal(r.code, 0, r.human);
    assert.deepEqual(r.data, { remote: 'origin', fetched: false, merged: false, pushed: false });
  } finally {
    await w.cleanup();
  }
});

// (c) remote without refs/notes/acorde yet: fetch is tolerated, push creates the ref (--remote <name>)
test('sync --remote <name> tolerates a remote with no notes ref and creates it on push', async () => {
  const w = await makeWorld();
  const bare2 = await mkdtemp(join(tmpdir(), 'acorde-sync-bare2-'));
  try {
    await execFileP('git', ['init', '--bare', '-b', 'main', bare2]);
    await w.aGit(['remote', 'add', 'backup', bare2]);
    await w.aGit(['push', 'backup', 'main']);
    await w.aGit([...NOTES, 'add', '-m', '{"task_id":"c-1"}', w.c1]);

    const r = await runSync(['--remote', 'backup'], w.aDir);
    assert.equal(r.code, 0, r.human);
    assert.deepEqual(r.data, { remote: 'backup', fetched: false, merged: false, pushed: true });

    const localSha = (await w.aGit(['rev-parse', 'refs/notes/acorde'])).trim();
    const { stdout } = await execFileP('git', ['--git-dir', bare2, 'rev-parse', 'refs/notes/acorde']);
    assert.equal(stdout.trim(), localSha);
  } finally {
    await rm(bare2, { recursive: true, force: true });
    await w.cleanup();
  }
});

// (d) push rejected once (the window where another machine lands+syncs between our fetch
// and our push): fetch + notes merge + single retry converges. A one-shot declining
// pre-receive hook simulates that transient rejection deterministically — git reports
// it exactly like a concurrent non-fast-forward ("[remote rejected]"), without racing
// a second process.
test('sync retries once after a push rejection and converges both clones', async () => {
  const w = await makeWorld();
  try {
    await w.aGit([...NOTES, 'add', '-m', '{"task_id":"from-A"}', w.c1]);
    assert.equal((await runSync([], w.aDir)).code, 0);

    await installPreReceiveHook(
      w.bare,
      '#!/bin/sh\nif [ ! -f declined-once ]; then : > declined-once; echo "simulated race" >&2; exit 1; fi\nexit 0\n',
    );

    await w.bGit([...NOTES, 'add', '-m', '{"task_id":"from-B"}', w.c2]);
    const r = await runSync([], w.bDir);
    assert.equal(r.code, 0, r.human);
    assert.equal(r.data.fetched, true);
    assert.equal(r.data.merged, true);
    assert.equal(r.data.pushed, true);
    // the hook really declined the first push (otherwise this test proves nothing)
    assert.ok(existsSync(join(w.bare, 'declined-once')), 'pre-receive hook never fired');

    // B holds both machines' notes…
    assert.match(await w.bGit([...NOTES, 'show', w.c1]), /from-A/);
    assert.match(await w.bGit([...NOTES, 'show', w.c2]), /from-B/);
    // …and the remote now holds B's merged notes commit
    const localSha = (await w.bGit(['rev-parse', 'refs/notes/acorde'])).trim();
    const { stdout } = await execFileP('git', ['--git-dir', w.bare, 'rev-parse', 'refs/notes/acorde']);
    assert.equal(stdout.trim(), localSha);

    // the other machine picks everything up on its next sync
    const rA = await runSync([], w.aDir);
    assert.equal(rA.code, 0, rA.human);
    assert.match(await w.aGit([...NOTES, 'show', w.c2]), /from-B/);
  } finally {
    await w.cleanup();
  }
});

// (e) still rejected after the single retry → exit code 6 (BUSY) with machine-readable
// detail. An always-declining pre-receive hook makes the second rejection deterministic.
test('sync still rejected after one retry returns code 6 with push_rejected detail', async () => {
  const w = await makeWorld();
  try {
    await installPreReceiveHook(w.bare, '#!/bin/sh\necho "always declined" >&2\nexit 1\n');
    await w.aGit([...NOTES, 'add', '-m', '{"task_id":"e-1"}', w.c1]);

    const r = await runSync([], w.aDir);
    assert.equal(r.code, 6, r.human);
    assert.equal(r.data.reason, 'push_rejected');
    assert.equal(r.data.remote, 'origin');
    assert.equal(r.data.pushed, false);
    assert.match(String(r.data.detail), /rejected|declined/);
    // local notes stay intact for the next attempt
    assert.match(await w.aGit([...NOTES, 'show', w.c1]), /e-1/);
  } finally {
    await w.cleanup();
  }
});

// (f) uninitialized repo
test('sync in an uninitialized repo throws UsageError', async () => {
  const repo = await makeRepo();
  try {
    await assert.rejects(runSync([], repo.dir), UsageError);
  } finally {
    await repo.cleanup();
  }
});

// --remote pointing nowhere is a usage error, not a crash
test('sync with an unknown remote name throws UsageError', async () => {
  const w = await makeWorld();
  try {
    await assert.rejects(runSync(['--remote', 'nope'], w.aDir), UsageError);
  } finally {
    await w.cleanup();
  }
});
