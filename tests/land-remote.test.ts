import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo, gitIn, acorde, writeAndCommit } from './helpers/fixtures.ts';
import { makePayloadCommit, LEASE_REF, type LeasePayload } from '../src/remote.ts';

const execFileP = promisify(execFile);

interface World {
  bare: string;
  aDir: string;
  bDir: string;
  aGit: (args: string[]) => Promise<string>;
  bGit: (args: string[]) => Promise<string>;
  cleanup: () => Promise<void>;
}

// one bare "remote" + two clones, BOTH acorde-initialized with --remote origin
// (the cross-machine opt-in): the pattern from tests/sync.test.ts
async function makeWorld(): Promise<World> {
  const a = await makeRepo();
  const bare = await mkdtemp(join(tmpdir(), 'acorde-landr-bare-'));
  await execFileP('git', ['init', '--bare', '-b', 'main', bare]);
  await a.git(['remote', 'add', 'origin', bare]);
  await a.git(['push', 'origin', 'main']);
  const bParent = await mkdtemp(join(tmpdir(), 'acorde-landr-b-'));
  const bDir = join(bParent, 'clone');
  await execFileP('git', ['clone', bare, bDir]);
  const bGit = gitIn(bDir);
  await bGit(['config', 'user.email', 'test@example.com']);
  await bGit(['config', 'user.name', 'Test']);
  assert.equal(
    (await acorde(['init', '--test-command', 'true', '--remote', 'origin'], { cwd: a.dir })).code,
    0,
  );
  assert.equal(
    (await acorde(['init', '--test-command', 'true', '--remote', 'origin'], { cwd: bDir })).code,
    0,
  );
  const cleanup = async (): Promise<void> => {
    // remove B's task worktrees (they live outside bDir) before its parent dir
    try {
      const list = (await bGit(['worktree', 'list', '--porcelain'])).split('\n');
      const paths = list
        .filter((l) => l.startsWith('worktree '))
        .map((l) => l.slice('worktree '.length))
        .filter((p) => p !== bDir);
      for (const p of paths) await rm(p, { recursive: true, force: true });
    } catch {
      /* clone may already be unusable */
    }
    await a.cleanup();
    await rm(bare, { recursive: true, force: true });
    await rm(bParent, { recursive: true, force: true });
  };
  return { bare, aDir: a.dir, bDir, aGit: a.git, bGit, cleanup };
}

async function startTask(
  repoDir: string,
  intent: string,
): Promise<{ task_id: string; worktree_path: string; branch: string }> {
  const r = await acorde(['start', intent, '--json'], { cwd: repoDir });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout) as { task_id: string; worktree_path: string; branch: string };
}

async function bareRef(bare: string, ref: string): Promise<string | null> {
  try {
    const { stdout } = await execFileP('git', ['--git-dir', bare, 'rev-parse', '--verify', ref]);
    return stdout.trim();
  } catch {
    return null;
  }
}

// plant a lease on the bare remote as if another machine held it
async function plantLease(w: World, payload: LeasePayload): Promise<string> {
  const sha = await makePayloadCommit({ cwd: w.aDir, json: JSON.stringify(payload) });
  await w.aGit(['push', 'origin', `${sha}:${LEASE_REF}`]);
  return sha;
}

// (a) remote commit point: the bare remote's main IS the commit point; local
// main follows, and the lease is released afterwards
test('land with remote pushes the merge to remote main, local main follows, lease released', async () => {
  const w = await makeWorld();
  try {
    const t = await startTask(w.aDir, 'helper remoto');
    await writeAndCommit(t.worktree_path, 'src/helper.ts', 'export const h = 1;\n', 'feat: helper');

    const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);

    const localMain = (await w.aGit(['rev-parse', 'main'])).trim();
    assert.equal(localMain, out.new_main);
    assert.equal(await bareRef(w.bare, 'refs/heads/main'), out.new_main); // remote = commit point
    assert.equal(await bareRef(w.bare, LEASE_REF), null); // lease released
  } finally {
    await w.cleanup();
  }
});

// (b) serialized two-clone contract (pinned): after A lands, B's land fails fast
// with code 5 / main_behind telling the agent to pull first; after the pull the
// same land goes through cleanly
test('after A lands, B gets main_behind (code 5); after pulling main, B lands cleanly', async () => {
  const w = await makeWorld();
  try {
    const ta = await startTask(w.aDir, 'tarea A');
    await writeAndCommit(ta.worktree_path, 'src/a.ts', 'export const a = 1;\n', 'feat: a');
    assert.equal((await acorde(['land', '--json'], { cwd: ta.worktree_path })).code, 0);

    const tb = await startTask(w.bDir, 'tarea B');
    await writeAndCommit(tb.worktree_path, 'src/b.ts', 'export const b = 1;\n', 'feat: b');
    const bMainBefore = (await w.bGit(['rev-parse', 'main'])).trim();

    const r1 = await acorde(['land', '--json'], { cwd: tb.worktree_path });
    assert.equal(r1.code, 5, r1.stdout + r1.stderr);
    const out1 = JSON.parse(r1.stdout);
    assert.equal(out1.reason, 'main_behind');
    assert.equal(out1.local_main, bMainBefore);
    assert.equal(out1.remote_main, await bareRef(w.bare, 'refs/heads/main'));
    assert.equal((await w.bGit(['rev-parse', 'main'])).trim(), bMainBefore); // untouched
    assert.equal(await bareRef(w.bare, LEASE_REF), null); // lease not leaked

    await w.bGit(['pull', 'origin', 'main']);
    const r2 = await acorde(['land', '--json'], { cwd: tb.worktree_path });
    assert.equal(r2.code, 0, r2.stdout + r2.stderr);
    const out2 = JSON.parse(r2.stdout);
    assert.equal(await bareRef(w.bare, 'refs/heads/main'), out2.new_main);
    assert.equal((await w.bGit(['rev-parse', 'main'])).trim(), out2.new_main);
  } finally {
    await w.cleanup();
  }
});

// (c) busy: a live foreign lease + --no-wait → same code 6 shape as the local
// lock, with additive holder info from the lease payload
test('land --no-wait while a live foreign lease is held returns 6 with holder info', async () => {
  const w = await makeWorld();
  try {
    const now = Date.now();
    const foreign = await plantLease(w, {
      holder_task: 'task-elsewhere',
      host: 'other-host',
      acquired_at: now,
      expires_at: now + 3_600_000,
    });
    const t = await startTask(w.bDir, 'espera remota');
    await writeAndCommit(t.worktree_path, 'src/b.ts', 'export const b = 1;\n', 'feat: b');
    const mainBefore = await bareRef(w.bare, 'refs/heads/main');

    const r = await acorde(['land', '--no-wait', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 6, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.reason, 'busy');
    assert.equal(out.holder_task, 'task-elsewhere');
    assert.equal(out.holder_host, 'other-host');
    assert.equal(await bareRef(w.bare, LEASE_REF), foreign); // live lease never stolen
    assert.equal(await bareRef(w.bare, 'refs/heads/main'), mainBefore);
  } finally {
    await w.cleanup();
  }
});

// (d) takeover: an expired lease (dead machine) is taken over and land proceeds
test('land takes over an expired lease and lands', async () => {
  const w = await makeWorld();
  try {
    const now = Date.now();
    await plantLease(w, {
      holder_task: 'task-dead',
      host: 'dead-host',
      acquired_at: now - 120_000,
      expires_at: now - 60_000, // expired
    });
    const t = await startTask(w.aDir, 'takeover');
    await writeAndCommit(t.worktree_path, 'src/t.ts', 'export const t = 1;\n', 'feat: t');

    const r = await acorde(['land', '--no-wait', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(await bareRef(w.bare, 'refs/heads/main'), out.new_main);
    assert.equal(await bareRef(w.bare, LEASE_REF), null); // released after landing
  } finally {
    await w.cleanup();
  }
});

// (e) lease_lost: the lease disappears between merge and push (the test command
// deletes it on the bare — it runs exactly in that window) → code 5 lease_lost
// and NEITHER main moves
test('land whose lease vanishes mid-land returns code 5 lease_lost and moves no main', async () => {
  const w = await makeWorld();
  try {
    // re-init: the test command is the seam — it runs between merge and push
    assert.equal(
      (
        await acorde(
          [
            'init',
            '--test-command',
            `git --git-dir ${w.bare} update-ref -d ${LEASE_REF}`,
            '--remote',
            'origin',
          ],
          { cwd: w.aDir },
        )
      ).code,
      0,
    );
    const t = await startTask(w.aDir, 'perder lease');
    await writeAndCommit(t.worktree_path, 'src/l.ts', 'export const l = 1;\n', 'feat: l');
    const localBefore = (await w.aGit(['rev-parse', 'main'])).trim();
    const remoteBefore = await bareRef(w.bare, 'refs/heads/main');

    const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 5, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.reason, 'lease_lost');
    assert.equal((await w.aGit(['rev-parse', 'main'])).trim(), localBefore); // local untouched
    assert.equal(await bareRef(w.bare, 'refs/heads/main'), remoteBefore); // remote untouched
  } finally {
    await w.cleanup();
  }
});

// (f) without remote the land flow is untouched v0.2: no acorde refs ever
// appear on any remote even when one exists in git config
test('land without --remote never touches the remote', async () => {
  const w = await makeWorld();
  try {
    // re-init WITHOUT --remote: meta remote is absent… but init is additive, so
    // build a third clone that was never remote-initialized instead
    const cParent = await mkdtemp(join(tmpdir(), 'acorde-landr-c-'));
    const cDir = join(cParent, 'clone');
    try {
      await execFileP('git', ['clone', w.bare, cDir]);
      const cGit = gitIn(cDir);
      await cGit(['config', 'user.email', 'test@example.com']);
      await cGit(['config', 'user.name', 'Test']);
      assert.equal((await acorde(['init', '--test-command', 'true'], { cwd: cDir })).code, 0);
      const t = await startTask(cDir, 'local puro');
      await writeAndCommit(t.worktree_path, 'src/c.ts', 'export const c = 1;\n', 'feat: c');
      const remoteMainBefore = await bareRef(w.bare, 'refs/heads/main');

      const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const out = JSON.parse(r.stdout);
      assert.equal((await cGit(['rev-parse', 'main'])).trim(), out.new_main); // local lands
      assert.equal(await bareRef(w.bare, 'refs/heads/main'), remoteMainBefore); // remote untouched
      assert.equal(await bareRef(w.bare, LEASE_REF), null); // no lease ever created
    } finally {
      try {
        const cGit = gitIn(cDir);
        const list = (await cGit(['worktree', 'list', '--porcelain'])).split('\n');
        const paths = list
          .filter((l) => l.startsWith('worktree '))
          .map((l) => l.slice('worktree '.length))
          .filter((p) => p !== cDir);
        for (const p of paths) await rm(p, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
      await rm(cParent, { recursive: true, force: true });
    }
  } finally {
    await w.cleanup();
  }
});

// (g) regression (adversarial verify finding): first land against a remote
// whose main ref does not exist yet must CREATE it, not fail as main_moved
test('first land against an empty remote creates remote main and succeeds', async () => {
  const a = await makeRepo();
  const bare = await mkdtemp(join(tmpdir(), 'acorde-landr-bare-'));
  try {
    await execFileP('git', ['init', '--bare', '-b', 'main', bare]);
    await a.git(['remote', 'add', 'origin', bare]); // note: main NEVER pushed
    assert.equal(
      (await acorde(['init', '--test-command', 'true', '--remote', 'origin'], { cwd: a.dir })).code,
      0,
    );
    const t = await startTask(a.dir, 'first ever land');
    await writeAndCommit(t.worktree_path, 'f.txt', 'hello', 'feat: f');
    const r = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout) as { new_main: string };
    assert.equal(await bareRef(bare, 'refs/heads/main'), out.new_main);
    assert.equal(await bareRef(bare, LEASE_REF), null); // lease released
  } finally {
    await a.cleanup();
    await rm(bare, { recursive: true, force: true });
  }
});
