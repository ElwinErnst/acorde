import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo, gitIn, acorde } from './helpers/fixtures.ts';
import {
  LEASE_REF,
  fetchRef,
  readRefPayload,
  makePayloadCommit,
  publishRef,
  deleteRef,
  leaseAcquire,
  leaseRenew,
  leaseVerify,
  leaseRelease,
  type LeasePayload,
} from '../src/remote.ts';
import { runInit } from '../src/commands/init.ts';
import { requireInit } from '../src/commands/types.ts';
import { UsageError } from '../src/errors.ts';

const execFileP = promisify(execFile);

interface World {
  bare: string;
  aDir: string;
  bDir: string;
  aGit: (args: string[]) => Promise<string>;
  bGit: (args: string[]) => Promise<string>;
  cleanup: () => Promise<void>;
}

// one bare file "remote" + two clones, the same topology sync.test.ts uses:
// A is the original repo (origin -> bare), B is an independent clone of bare
async function makeWorld(): Promise<World> {
  const a = await makeRepo();
  const bare = await mkdtemp(join(tmpdir(), 'acorde-remote-bare-'));
  await execFileP('git', ['init', '--bare', '-b', 'main', bare]);
  await a.git(['remote', 'add', 'origin', bare]);
  await a.git(['push', 'origin', 'main']);
  const bParent = await mkdtemp(join(tmpdir(), 'acorde-remote-b-'));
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

async function bareRefSha(bare: string, ref: string): Promise<string> {
  const { stdout } = await execFileP('git', ['--git-dir', bare, 'rev-parse', ref]);
  return stdout.trim();
}

// ---------------------------------------------------------------------------
// FOUNDATION PIN — if this fails, the whole v0.3 design is invalid: file
// remotes must evaluate --force-with-lease CAS exactly like a real server.
// ---------------------------------------------------------------------------
test('FOUNDATION: file remotes honor --force-with-lease CAS (stale rejected, correct succeeds, must-not-exist create)', async () => {
  const w = await makeWorld();
  try {
    const ref = 'refs/acorde/cas-pin';
    const s1 = await makePayloadCommit({ cwd: w.aDir, json: '{"v":1}' });
    const s2 = await makePayloadCommit({ cwd: w.aDir, json: '{"v":2}' });
    const s3 = await makePayloadCommit({ cwd: w.aDir, json: '{"v":3}' });

    // create when absent (expected null = must not exist)
    assert.equal(await publishRef({ cwd: w.aDir, remote: 'origin', ref, sha: s1, expected: null }), 'ok');
    assert.equal(await bareRefSha(w.bare, ref), s1);

    // create again while it exists is rejected, not clobbered
    assert.equal(await publishRef({ cwd: w.aDir, remote: 'origin', ref, sha: s2, expected: null }), 'rejected');
    assert.equal(await bareRefSha(w.bare, ref), s1);

    // correct expected succeeds
    assert.equal(await publishRef({ cwd: w.aDir, remote: 'origin', ref, sha: s2, expected: s1 }), 'ok');
    assert.equal(await bareRefSha(w.bare, ref), s2);

    // stale expected rejected, ref untouched
    assert.equal(await publishRef({ cwd: w.aDir, remote: 'origin', ref, sha: s3, expected: s1 }), 'rejected');
    assert.equal(await bareRefSha(w.bare, ref), s2);
  } finally {
    await w.cleanup();
  }
});

// payload round-trip across machines: make in A, publish, fetch+read in B
test('payload round-trip: makePayloadCommit/publishRef in A, fetchRef/readRefPayload in B', async () => {
  const w = await makeWorld();
  try {
    const ref = 'refs/acorde/tasks/t-roundtrip';
    const payload = { task_id: 't-roundtrip', intent: 'round trip', status: 'active' };
    const sha = await makePayloadCommit({ cwd: w.aDir, json: JSON.stringify(payload) });
    assert.equal(await publishRef({ cwd: w.aDir, remote: 'origin', ref, sha, expected: null }), 'ok');

    const seen = await fetchRef({ cwd: w.bDir, remote: 'origin', ref });
    assert.equal(seen, sha);
    const read = await readRefPayload({ cwd: w.bDir, sha: seen as string });
    assert.deepEqual(read, payload);
  } finally {
    await w.cleanup();
  }
});

// missing ref is null, not an error (distinguished from real failures)
test('fetchRef returns null for a missing ref and throws for an unknown remote', async () => {
  const w = await makeWorld();
  try {
    assert.equal(await fetchRef({ cwd: w.aDir, remote: 'origin', ref: 'refs/acorde/never-pushed' }), null);
    await assert.rejects(fetchRef({ cwd: w.aDir, remote: 'no-such-remote', ref: LEASE_REF }));
  } finally {
    await w.cleanup();
  }
});

// deleteRef is lease-protected: stale expected rejected, correct expected deletes
test('deleteRef: stale expected is rejected, correct expected deletes the ref', async () => {
  const w = await makeWorld();
  try {
    const ref = 'refs/acorde/tasks/t-del';
    const s1 = await makePayloadCommit({ cwd: w.aDir, json: '{"v":1}' });
    const s2 = await makePayloadCommit({ cwd: w.aDir, json: '{"v":2}' });
    assert.equal(await publishRef({ cwd: w.aDir, remote: 'origin', ref, sha: s2, expected: null }), 'ok');

    assert.equal(await deleteRef({ cwd: w.aDir, remote: 'origin', ref, expected: s1 }), 'rejected');
    assert.equal(await bareRefSha(w.bare, ref), s2); // survived the stale delete

    assert.equal(await deleteRef({ cwd: w.aDir, remote: 'origin', ref, expected: s2 }), 'ok');
    assert.equal(await fetchRef({ cwd: w.aDir, remote: 'origin', ref }), null);
  } finally {
    await w.cleanup();
  }
});

// lease: create when absent; live lease is busy and exposes the holder payload
test('leaseAcquire: creates when absent; second sequential acquire sees the first and is busy', async () => {
  const w = await makeWorld();
  try {
    const before = Date.now();
    const r1 = await leaseAcquire({ cwd: w.aDir, remote: 'origin', ttlMs: 60_000, holderTask: 't-A' });
    assert.equal(r1.status, 'acquired');
    if (r1.status !== 'acquired') return;
    assert.equal(r1.payload.holder_task, 't-A');
    assert.ok(r1.payload.expires_at >= before + 60_000);
    assert.equal(await bareRefSha(w.bare, LEASE_REF), r1.sha);

    // CAS race, sequential form: the second acquire sees the first => busy
    const r2 = await leaseAcquire({ cwd: w.bDir, remote: 'origin', ttlMs: 60_000, holderTask: 't-B' });
    assert.equal(r2.status, 'busy');
    if (r2.status !== 'busy') return;
    assert.equal(r2.holder?.holder_task, 't-A');
    assert.equal(await bareRefSha(w.bare, LEASE_REF), r1.sha); // untouched
  } finally {
    await w.cleanup();
  }
});

// takeover is allowed ONLY after expiry: an already-expired lease (written
// directly, as a "dead" machine would leave behind) is taken over via CAS
test('leaseAcquire: takes over an expired lease, by CAS on the expired sha', async () => {
  const w = await makeWorld();
  try {
    const dead: LeasePayload = {
      holder_task: 't-dead',
      host: 'dead-host',
      acquired_at: Date.now() - 120_000,
      expires_at: Date.now() - 60_000, // already expired
    };
    const deadSha = await makePayloadCommit({ cwd: w.aDir, json: JSON.stringify(dead) });
    assert.equal(
      await publishRef({ cwd: w.aDir, remote: 'origin', ref: LEASE_REF, sha: deadSha, expected: null }),
      'ok',
    );

    const r = await leaseAcquire({ cwd: w.bDir, remote: 'origin', ttlMs: 60_000, holderTask: 't-B' });
    assert.equal(r.status, 'acquired');
    if (r.status !== 'acquired') return;
    assert.equal(r.payload.holder_task, 't-B');
    assert.equal(await bareRefSha(w.bare, LEASE_REF), r.sha);
  } finally {
    await w.cleanup();
  }
});

// the racing window at primitive level: a create that lost the race is
// rejected server-side, never clobbering the winner
test('publishRef create race: losing create is rejected once a lease exists', async () => {
  const w = await makeWorld();
  try {
    const rA = await leaseAcquire({ cwd: w.aDir, remote: 'origin', ttlMs: 60_000, holderTask: 't-A' });
    assert.equal(rA.status, 'acquired');
    if (rA.status !== 'acquired') return;

    // B raced: it saw no lease (expected null) but A got there first
    const late = await makePayloadCommit({ cwd: w.bDir, json: '{"holder_task":"t-B"}' });
    assert.equal(
      await publishRef({ cwd: w.bDir, remote: 'origin', ref: LEASE_REF, sha: late, expected: null }),
      'rejected',
    );
    assert.equal(await bareRefSha(w.bare, LEASE_REF), rA.sha);
  } finally {
    await w.cleanup();
  }
});

// renew extends our own lease via CAS; verify tracks whose sha the ref holds;
// release deletes lease-protected and tolerates already-gone
test('leaseRenew + leaseVerify + leaseRelease lifecycle', async () => {
  const w = await makeWorld();
  try {
    const r = await leaseAcquire({ cwd: w.aDir, remote: 'origin', ttlMs: 1_000, holderTask: 't-A' });
    assert.equal(r.status, 'acquired');
    if (r.status !== 'acquired') return;

    assert.equal(await leaseVerify({ cwd: w.aDir, remote: 'origin', ownSha: r.sha }), true);

    const renewed = await leaseRenew({
      cwd: w.aDir,
      remote: 'origin',
      ownSha: r.sha,
      ttlMs: 60_000,
      holderTask: 't-A',
    });
    assert.notEqual(renewed, 'lost');
    assert.notEqual(renewed, r.sha);
    assert.equal(await bareRefSha(w.bare, LEASE_REF), renewed);
    const payload = (await readRefPayload({ cwd: w.aDir, sha: renewed })) as unknown as LeasePayload;
    assert.equal(payload.holder_task, 't-A');
    assert.equal(payload.acquired_at, r.payload.acquired_at); // renew keeps the original acquisition
    assert.ok(payload.expires_at > r.payload.expires_at);

    // old sha no longer verifies, new one does
    assert.equal(await leaseVerify({ cwd: w.aDir, remote: 'origin', ownSha: r.sha }), false);
    assert.equal(await leaseVerify({ cwd: w.aDir, remote: 'origin', ownSha: renewed }), true);

    assert.equal(await leaseRelease({ cwd: w.aDir, remote: 'origin', ownSha: renewed }), 'released');
    assert.equal(await fetchRef({ cwd: w.aDir, remote: 'origin', ref: LEASE_REF }), null);

    // releasing an already-gone lease is tolerated
    assert.equal(await leaseRelease({ cwd: w.aDir, remote: 'origin', ownSha: renewed }), 'released');
  } finally {
    await w.cleanup();
  }
});

// renewing after losing the lease reports 'lost' and never clobbers the taker
test('leaseRenew returns lost after a takeover and leaves the new holder intact', async () => {
  const w = await makeWorld();
  try {
    const rA = await leaseAcquire({ cwd: w.aDir, remote: 'origin', ttlMs: 1, holderTask: 't-A' });
    assert.equal(rA.status, 'acquired');
    if (rA.status !== 'acquired') return;
    await new Promise((res) => setTimeout(res, 10)); // let the 1ms lease expire

    const rB = await leaseAcquire({ cwd: w.bDir, remote: 'origin', ttlMs: 60_000, holderTask: 't-B' });
    assert.equal(rB.status, 'acquired');
    if (rB.status !== 'acquired') return;

    const renewed = await leaseRenew({
      cwd: w.aDir,
      remote: 'origin',
      ownSha: rA.sha,
      ttlMs: 60_000,
      holderTask: 't-A',
    });
    assert.equal(renewed, 'lost');
    assert.equal(await bareRefSha(w.bare, LEASE_REF), rB.sha);
    // and A releasing its stale sha must not delete B's lease
    assert.equal(await leaseRelease({ cwd: w.aDir, remote: 'origin', ownSha: rA.sha }), 'lost');
    assert.equal(await bareRefSha(w.bare, LEASE_REF), rB.sha);
  } finally {
    await w.cleanup();
  }
});

// ---------------------------------------------------------------------------
// init --remote (S1)
// ---------------------------------------------------------------------------

test('init --remote with an unknown remote name throws UsageError and stores nothing', async () => {
  const repo = await makeRepo();
  try {
    await assert.rejects(
      runInit(['--test-command', 'true', '--remote', 'nope'], repo.dir),
      UsageError,
    );
  } finally {
    await repo.cleanup();
  }
});

test('init --remote stores the remote; Ctx exposes it; success data includes it', async () => {
  const w = await makeWorld();
  try {
    const r = await runInit(['--test-command', 'true', '--remote', 'origin'], w.aDir);
    assert.equal(r.code, 0, r.human);
    assert.equal(r.data.remote, 'origin');

    const ctx = await requireInit(w.aDir);
    try {
      assert.equal(ctx.remote, 'origin');
    } finally {
      ctx.db.close();
    }
  } finally {
    await w.cleanup();
  }
});

test('init without --remote: output has no remote key and Ctx.remote is undefined', async () => {
  const repo = await makeRepo();
  try {
    const r = await acorde(['init', '--test-command', 'true', '--json'], { cwd: repo.dir });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(!('remote' in out), `unexpected remote key in ${r.stdout}`);

    const direct = await runInit(['--test-command', 'true'], repo.dir);
    assert.ok(!('remote' in direct.data), 'remote key must be absent, not null');

    const ctx = await requireInit(repo.dir);
    try {
      assert.equal(ctx.remote, undefined);
      assert.ok(!('remote' in ctx), 'Ctx.remote must be absent when unset');
    } finally {
      ctx.db.close();
    }
  } finally {
    await repo.cleanup();
  }
});
