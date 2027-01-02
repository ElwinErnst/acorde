import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { git, GitError } from '../git.ts';
import { captureSignature } from '../capture/index.ts';
import { CODES } from '../codes.ts';
import { UsageError } from '../errors.ts';
import { getMeta } from '../db.ts';
import {
  fetchRef,
  leaseAcquire,
  leaseRenew,
  leaseVerify,
  leaseRelease,
  publishRef,
  type LeaseAcquireResult,
} from '../remote.ts';
import { requireInit, parseFlags, type Result } from './types.ts';
import { publishTask } from './registry.ts';
import { acquire, beat, release, holderTask, BEAT_MS, POLL_MS } from './land/queue.ts';

const DEFAULT_LEASE_TTL_MS = 60_000;

// mutable cross-machine lease state shared between the heartbeat and the land
// flow: `sha` is ours on the remote, `lost` is latched by a failed renew,
// `frozen` stops renewals before the commit-point verify so a concurrent renew
// can never move the sha out from under it
interface LeaseState {
  sha: string | null;
  lost: boolean;
  frozen: boolean;
  renewing: Promise<void> | null;
}

interface TaskRow {
  id: string;
  intent: string;
  branch: string;
  base_commit: string;
  agent_id: string | null;
  parent_task_id: string | null;
}

export async function runLand(argv: string[], cwd: string): Promise<Result> {
  const { values } = parseFlags(() =>
    parseArgs({
      args: argv,
      options: { 'no-wait': { type: 'boolean' }, timeout: { type: 'string' } },
      allowPositionals: false,
    }),
  );
  // --timeout bounds the whole wait (local lock + remote lease); on expiry the
  // outcome is the same frozen busy shape --no-wait produces (code 6)
  let deadline = Infinity;
  if (values.timeout !== undefined) {
    const secs = Number(values.timeout);
    if (!Number.isFinite(secs) || secs <= 0) {
      throw new UsageError('--timeout requires a positive number of seconds');
    }
    deadline = Date.now() + secs * 1000;
  }
  const ctx = await requireInit(cwd);
  try {
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).stdout.trim();
    const task = ctx.db
      .prepare("SELECT id, intent, branch, base_commit, agent_id, parent_task_id FROM tasks WHERE branch = ? AND status = 'active'")
      .get(branch) as TaskRow | undefined;
    if (!task) {
      throw new UsageError(`no active acorde task for branch ${branch} — run land inside a task worktree`);
    }

    const got = await acquire(ctx.db, task.id, {
      wait: !values['no-wait'],
      deadlineMs: deadline,
    });
    if (got === 'busy') {
      const holder = holderTask(ctx.db);
      return {
        code: CODES.BUSY,
        data: { reason: 'busy', holder_task: holder },
        human: `land busy: task ${holder ?? '?'} holds the lock (retry without --no-wait to queue up)`,
      };
    }

    // we hold the lock, so any land_queue row still 'running' was left by a
    // land that died before its cleanup ran (e.g. kill -9 mid-land): close it
    // as failed so the queue never shows a phantom land running forever
    ctx.db
      .prepare(
        "UPDATE land_queue SET status = 'failed', finished_at = ?, error = ? WHERE status = 'running'",
      )
      .run(
        Date.now(),
        JSON.stringify({ reason: 'crashed', detail: 'recovered by a later land: holder died mid-land' }),
      );

    // only the lock holder may clean crashed lands' leftovers: a waiter doing
    // this earlier would delete the ACTIVE holder's temp worktree
    await cleanupOrphanLandWorktrees(cwd);

    const now = Date.now();
    const queueId = ctx.db
      .prepare(
        "INSERT INTO land_queue (task_id, status, enqueued_at, started_at) VALUES (?, 'running', ?, ?)",
      )
      .run(task.id, now, now).lastInsertRowid;
    const ttlMsRaw = Number(getMeta(ctx.db, 'lease_ttl_ms'));
    const ttlMs = Number.isFinite(ttlMsRaw) && ttlMsRaw > 0 ? ttlMsRaw : DEFAULT_LEASE_TTL_MS;
    const lease: LeaseState = { sha: null, lost: false, frozen: false, renewing: null };
    const remote = ctx.remote;
    const heartbeat = setInterval(() => {
      beat(ctx.db);
      if (remote && lease.sha && !lease.lost && !lease.frozen && !lease.renewing) {
        lease.renewing = leaseRenew({ cwd, remote, ownSha: lease.sha, ttlMs, holderTask: task.id })
          .then((r) => {
            if (r === 'lost') lease.lost = true;
            else lease.sha = r;
          })
          .catch(() => {
            // transient network error: the next beat retries; the commit-point
            // verify is the gate that actually protects main
          })
          .finally(() => {
            lease.renewing = null;
          });
      }
    }, BEAT_MS);
    let tmpBase: string | null = null;
    try {
      // cross-machine lease AFTER the local lock (local sqlite serializes the
      // same machine cheaply; the remote lease serializes machines)
      if (remote) {
        const got = await acquireLease(cwd, remote, ttlMs, task.id, !values['no-wait'], deadline);
        if (got.status === 'busy') {
          const h = got.holder;
          return fail(ctx.db, queueId, {
            code: CODES.BUSY,
            data: {
              reason: 'busy',
              ...(h !== undefined
                ? { holder_task: h.holder_task, holder_host: h.host, lease_expires_at: h.expires_at }
                : {}),
            },
            human: `land busy: remote lease held by task ${h?.holder_task ?? '?'} on ${h?.host ?? '?'} (retry without --no-wait to queue up)`,
          });
        }
        lease.sha = got.sha;
      }

      const expected = (await git(['rev-parse', ctx.mainBranch], { cwd })).stdout.trim();

      // main_behind gate: with a remote, landing onto a stale local main would
      // only be rejected at the final CAS push — fail fast and tell the agent
      // to pull/rebase first. remoteMain is also the CAS expectation for the
      // commit-point push below: null means the remote ref must not exist yet
      // (first land), so the push creates it instead of expecting local main.
      let remoteMain: string | null = null;
      if (remote) {
        remoteMain = await fetchRef({ cwd, remote, ref: `refs/heads/${ctx.mainBranch}` });
        if (remoteMain !== null && remoteMain !== expected) {
          return fail(ctx.db, queueId, {
            code: CODES.MAIN_MOVED,
            data: { reason: 'main_behind', local_main: expected, remote_main: remoteMain },
            human: `land blocked: local ${ctx.mainBranch} is not at the remote's ${ctx.mainBranch} — pull/rebase first (git pull ${remote} ${ctx.mainBranch}) and retry`,
          });
        }
      }

      // contract gate: what this task assumed vs. current main (its own changes
      // are not on main yet, so they never count)
      const assumes = ctx.db
        .prepare('SELECT file, symbol, signature_at_start FROM assumes WHERE task_id = ?')
        .all(task.id) as Array<{ file: string; symbol: string; signature_at_start: string }>;
      const broken = [];
      for (const a of assumes) {
        const signatureNow = await captureSignature({
          repoDir: cwd,
          commit: expected,
          file: a.file,
          symbol: a.symbol,
          captureCmd: ctx.captureCmd,
        });
        if (signatureNow !== a.signature_at_start) {
          // the assumption is satisfied again if the task already integrated the
          // new contract (its own HEAD sees the same signature main has now)
          const atTaskHead = await captureSignature({
            repoDir: cwd,
            commit: task.branch,
            file: a.file,
            symbol: a.symbol,
            captureCmd: ctx.captureCmd,
          });
          if (atTaskHead === signatureNow) continue;
          broken.push({
            file: a.file,
            symbol: a.symbol,
            signature_at_start: a.signature_at_start,
            signature_now: signatureNow,
          });
        }
      }
      if (broken.length > 0) {
        return fail(ctx.db, queueId, {
          code: CODES.CONTRACT,
          data: { reason: 'broken_contract', broken_contracts: broken },
          human:
            `land blocked: assumed contract changed on ${ctx.mainBranch}\n` +
            broken
              .map(
                (b) =>
                  `  ${b.file}#${b.symbol}\n    at start: ${b.signature_at_start}\n    now:      ${b.signature_now ?? '(gone)'}`,
              )
              .join('\n') +
            '\nRebase your task onto current main and revisit the assumption.',
        });
      }

      // all merge work happens in a temp worktree; main is untouched until the final CAS
      tmpBase = await mkdtemp(join(tmpdir(), 'acorde-land-'));
      const tmpWt = join(tmpBase, 'wt');
      await git(['worktree', 'add', '--detach', tmpWt, expected], { cwd });
      // lineage trailers go on the merge commit itself; without the identity
      // flags the message stays byte-identical to previous versions
      const trailers = [
        ...(task.agent_id != null ? [`Acorde-Agent: ${task.agent_id}`] : []),
        ...(task.parent_task_id != null ? [`Acorde-Parent-Task: ${task.parent_task_id}`] : []),
      ];
      const mergeMessage =
        `acorde: land ${task.id}: ${task.intent}` +
        (trailers.length > 0 ? `\n\n${trailers.join('\n')}` : '');
      try {
        await git(['merge', '--no-ff', '-m', mergeMessage, task.branch], { cwd: tmpWt });
      } catch (err) {
        if (err instanceof GitError) {
          // only a real conflict (unmerged index entries in the temp worktree)
          // may carry the frozen merge_conflict label; any other merge failure
          // is an environment error and surfaces as-is (protocol §2-3)
          const unmerged = (await git(['ls-files', '-u'], { cwd: tmpWt })).stdout.trim();
          if (unmerged !== '') {
            return fail(ctx.db, queueId, {
              code: CODES.USAGE,
              data: { reason: 'merge_conflict', detail: err.stderr || err.message },
              human: `land blocked: real merge conflict with ${ctx.mainBranch} — resolve it in your worktree (merge ${ctx.mainBranch} into your branch) and retry`,
            });
          }
          return fail(ctx.db, queueId, {
            code: CODES.USAGE,
            data: { error: 'git merge failed', detail: err.stderr || err.message },
            human: `land failed: git merge failed (${ctx.mainBranch} untouched)\n${err.stderr || err.message}`,
          });
        }
        throw err;
      }
      const merge = (await git(['rev-parse', 'HEAD'], { cwd: tmpWt })).stdout.trim();
      if (merge === expected) {
        // the branch adds no commits over main ("Already up to date"): nothing to
        // integrate — never CAS, and never touch the previous land's audit note
        const result = { outcome: 'nothing_to_land', old_main: expected, new_main: expected };
        ctx.db
          .prepare("UPDATE land_queue SET status = 'done', finished_at = ?, result = ? WHERE id = ?")
          .run(Date.now(), JSON.stringify(result), queueId);
        return {
          code: CODES.OK,
          data: { task_id: task.id, reason: 'nothing_to_land', old_main: expected, new_main: expected },
          human: `nothing to land: ${task.branch} adds no commits over ${ctx.mainBranch}`,
        };
      }

      const tests = await runTests(ctx.testCommand, tmpWt);
      if (!tests.ok) {
        return fail(ctx.db, queueId, {
          code: CODES.TESTS,
          data: { reason: 'tests_failed', test_output_tail: tests.tail },
          human: `land blocked: tests failed on the merged tree (${ctx.mainBranch} untouched)\n--- tail ---\n${tests.tail}`,
        });
      }

      // with a remote, the REMOTE main is the commit point: verify we still own
      // the lease (laptop-sleep mitigation), CAS-push the merge, and only then
      // let the local ref follow
      if (remote) {
        lease.frozen = true; // no renew may move the sha between verify and push
        if (lease.renewing) await lease.renewing;
        const stillOurs =
          !lease.lost &&
          lease.sha !== null &&
          (await leaseVerify({ cwd, remote, ownSha: lease.sha }));
        if (!stillOurs) {
          return fail(ctx.db, queueId, {
            code: CODES.MAIN_MOVED,
            data: { reason: 'lease_lost', expected_main: expected },
            human: `land blocked: the cross-machine lease was lost while landing (${ctx.mainBranch} untouched) — retry acorde land`,
          });
        }
        const pushed = await publishRef({
          cwd,
          remote,
          ref: `refs/heads/${ctx.mainBranch}`,
          sha: merge,
          expected: remoteMain,
        });
        if (pushed === 'rejected') {
          return fail(ctx.db, queueId, {
            code: CODES.MAIN_MOVED,
            data: { reason: 'main_moved', expected_main: expected },
            human: `land blocked: ${ctx.mainBranch} moved while landing — retry acorde land`,
          });
        }
      }

      // atomic compare-and-swap: the ONLY moment local main changes (with a
      // remote it follows the already-pushed remote main; kept as a CAS anyway)
      try {
        await git(['update-ref', `refs/heads/${ctx.mainBranch}`, merge, expected], { cwd });
      } catch (err) {
        if (err instanceof GitError) {
          // only a CAS failure (main really moved off `expected`) may carry
          // the frozen main_moved label; any other update-ref failure (e.g. a
          // leftover ref lock) is an environment error and surfaces as-is
          const mainNow = (await git(['rev-parse', ctx.mainBranch], { cwd })).stdout.trim();
          if (mainNow !== expected) {
            return fail(ctx.db, queueId, {
              code: CODES.MAIN_MOVED,
              data: { reason: 'main_moved', expected_main: expected },
              human: `land blocked: ${ctx.mainBranch} moved while landing — retry acorde land`,
            });
          }
          return fail(ctx.db, queueId, {
            code: CODES.USAGE,
            data: { error: `git update-ref failed on ${ctx.mainBranch}`, detail: err.stderr || err.message },
            human: `land failed: git update-ref on ${ctx.mainBranch} failed (${ctx.mainBranch} untouched)\n${err.stderr || err.message}`,
          });
        }
        throw err;
      }

      const note = JSON.stringify({
        task_id: task.id,
        intent: task.intent,
        // keys absent (not null) when the task has no identity/lineage
        ...(task.agent_id != null ? { agent_id: task.agent_id } : {}),
        ...(task.parent_task_id != null ? { parent_task_id: task.parent_task_id } : {}),
        assumes: assumes.map((a) => ({ ...a, signature_at_land: a.signature_at_start })),
        tests: { command: ctx.testCommand, ok: true, output_tail: tests.tail },
      });
      await git(['notes', '--ref', 'refs/notes/acorde', 'add', '-m', note, merge], { cwd });

      const result = { outcome: 'landed', old_main: expected, new_main: merge };
      ctx.db
        .prepare("UPDATE tasks SET status = 'landed', updated_at = ? WHERE id = ?")
        .run(Date.now(), task.id);
      ctx.db
        .prepare("UPDATE land_queue SET status = 'done', finished_at = ?, result = ? WHERE id = ?")
        .run(Date.now(), JSON.stringify(result), queueId);
      // registry mirror (landed state): best effort — the land itself already
      // committed, so a publish failure degrades to a warning, never an error
      let registryWarning = '';
      if (remote) {
        try {
          await publishTask({
            cwd,
            remote,
            task: { ...task, status: 'landed', updated_at: Date.now() },
          });
        } catch {
          registryWarning = `\n  warning: could not publish refs/acorde/tasks/${task.id} to ${remote} — run acorde sync later`;
        }
      }
      return {
        code: CODES.OK,
        data: {
          task_id: task.id,
          old_main: expected,
          new_main: merge,
          merge_commit: merge,
          ...(remote ? { registry_published: registryWarning === '' } : {}),
        },
        human:
          `landed ${task.id}: ${ctx.mainBranch} ${expected.slice(0, 7)} → ${merge.slice(0, 7)}` +
          registryWarning,
      };
    } finally {
      clearInterval(heartbeat);
      if (lease.renewing) await lease.renewing; // never release under an in-flight renew
      if (remote && lease.sha) {
        try {
          await leaseRelease({ cwd, remote, ownSha: lease.sha });
          // 'released' or 'lost' — both tolerated: an already-gone or taken-over
          // lease needs (and must get) no delete from us
        } catch {
          // network error on release: the TTL expiry is the fallback
        }
      }
      if (tmpBase) {
        try {
          await git(['worktree', 'remove', '--force', join(tmpBase, 'wt')], { cwd });
        } catch {
          /* worktree may not exist; prune below */
        }
        try {
          await git(['worktree', 'prune'], { cwd });
        } catch {
          /* best effort */
        }
        await rm(tmpBase, { recursive: true, force: true });
      }
      release(ctx.db);
    }
  } finally {
    ctx.db.close();
  }
}

// acquire the remote lease, polling at the same cadence as the local lock
// queue; acquisition itself (CAS create / expired takeover / busy) lives in
// src/remote.ts
async function acquireLease(
  cwd: string,
  remote: string,
  ttlMs: number,
  taskId: string,
  wait: boolean,
  deadlineMs: number,
): Promise<LeaseAcquireResult> {
  for (;;) {
    const r = await leaseAcquire({ cwd, remote, ttlMs, holderTask: taskId });
    // deadline reached (--timeout): surface the busy result as --no-wait would
    if (r.status === 'acquired' || !wait || Date.now() >= deadlineMs) return r;
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
}

function fail(
  db: DatabaseSync,
  queueId: number | bigint,
  result: Result,
): Result {
  db.prepare("UPDATE land_queue SET status = 'failed', finished_at = ?, error = ? WHERE id = ?").run(
    Date.now(),
    JSON.stringify(result.data),
    queueId,
  );
  return result;
}

// test_command is the user's own shell command — same trust model as
// capture_cmd in capture/cmd.ts (the only places shell=true is allowed)
function runTests(command: string, cwd: string): Promise<{ ok: boolean; tail: string }> {
  return new Promise((res) => {
    const child = spawn(command, { shell: true, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    child.stdout.on('data', (d: Buffer) => (buf += d.toString()));
    child.stderr.on('data', (d: Buffer) => (buf += d.toString()));
    child.on('error', (err) => res({ ok: false, tail: String(err) }));
    child.on('close', (code) =>
      res({ ok: code === 0, tail: buf.split('\n').slice(-50).join('\n').trim() }),
    );
  });
}

async function cleanupOrphanLandWorktrees(cwd: string): Promise<void> {
  const { stdout } = await git(['worktree', 'list', '--porcelain'], { cwd });
  const paths = stdout
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
  for (const p of paths) {
    if (p.includes('acorde-land-')) {
      try {
        await git(['worktree', 'remove', '--force', p], { cwd });
      } catch {
        /* stale entry: prune handles it */
      }
      await rm(p, { recursive: true, force: true }).catch(() => {});
    }
  }
  await git(['worktree', 'prune'], { cwd });
}
