import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { git, GitError } from '../git.ts';
import { captureSignature } from '../symbols.ts';
import { CODES } from '../codes.ts';
import { UsageError } from '../errors.ts';
import { requireInit, parseFlags, type Result } from './types.ts';
import { acquire, beat, release, holderTask, BEAT_MS } from './land/queue.ts';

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
    parseArgs({ args: argv, options: { 'no-wait': { type: 'boolean' } }, allowPositionals: false }),
  );
  const ctx = await requireInit(cwd);
  try {
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).stdout.trim();
    const task = ctx.db
      .prepare("SELECT id, intent, branch, base_commit, agent_id, parent_task_id FROM tasks WHERE branch = ? AND status = 'active'")
      .get(branch) as TaskRow | undefined;
    if (!task) {
      throw new UsageError(`no active acorde task for branch ${branch} — run land inside a task worktree`);
    }

    const got = await acquire(ctx.db, task.id, { wait: !values['no-wait'] });
    if (got === 'busy') {
      const holder = holderTask(ctx.db);
      return {
        code: CODES.BUSY,
        data: { reason: 'busy', holder_task: holder },
        human: `land busy: task ${holder ?? '?'} holds the lock (retry without --no-wait to queue up)`,
      };
    }

    // only the lock holder may clean crashed lands' leftovers: a waiter doing
    // this earlier would delete the ACTIVE holder's temp worktree
    await cleanupOrphanLandWorktrees(cwd);

    const now = Date.now();
    const queueId = ctx.db
      .prepare(
        "INSERT INTO land_queue (task_id, status, enqueued_at, started_at) VALUES (?, 'running', ?, ?)",
      )
      .run(task.id, now, now).lastInsertRowid;
    const heartbeat = setInterval(() => beat(ctx.db), BEAT_MS);
    let tmpBase: string | null = null;
    try {
      const expected = (await git(['rev-parse', ctx.mainBranch], { cwd })).stdout.trim();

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
        });
        if (signatureNow !== a.signature_at_start) {
          // the assumption is satisfied again if the task already integrated the
          // new contract (its own HEAD sees the same signature main has now)
          const atTaskHead = await captureSignature({
            repoDir: cwd,
            commit: task.branch,
            file: a.file,
            symbol: a.symbol,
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
          return fail(ctx.db, queueId, {
            code: CODES.USAGE,
            data: { reason: 'merge_conflict', detail: err.stderr || err.message },
            human: `land blocked: real merge conflict with ${ctx.mainBranch} — resolve it in your worktree (merge ${ctx.mainBranch} into your branch) and retry`,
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

      // atomic compare-and-swap: the ONLY moment main changes
      try {
        await git(['update-ref', `refs/heads/${ctx.mainBranch}`, merge, expected], { cwd });
      } catch (err) {
        if (err instanceof GitError) {
          return fail(ctx.db, queueId, {
            code: CODES.MAIN_MOVED,
            data: { reason: 'main_moved', expected_main: expected },
            human: `land blocked: ${ctx.mainBranch} moved while landing — retry acorde land`,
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
      return {
        code: CODES.OK,
        data: { task_id: task.id, old_main: expected, new_main: merge, merge_commit: merge },
        human: `landed ${task.id}: ${ctx.mainBranch} ${expected.slice(0, 7)} → ${merge.slice(0, 7)}`,
      };
    } finally {
      clearInterval(heartbeat);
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

// test_command is the user's own shell command: the single place shell=true is allowed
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
